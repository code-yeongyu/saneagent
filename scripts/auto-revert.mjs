#!/usr/bin/env node
// senpi#7969: the safety net behind "PR CI green -> merge". Pull requests run the light CI set; the push to main after a
// merge runs the full set. When that main run of CI is red, auto-revert.yml runs this script, which finds the merge that
// turned main red and opens a revert pull request for it with the automation token, so the revert's own CI runs. The
// revert is labelled, the original pull request gets a comment, and auto-merge lands the revert once its CI is green.
//
// Culprit: walk main's first-parent history back from the red commit. Commits without a settled CI run belong to the
// range (a newer push replaces a main run still queued, senpi#7910); the first commit with a green run ends it. When a
// red run comes first instead, main was already red before this range, and its own revert is (or was) handled by the
// run that saw it first, so nothing is done. In the range, only pull request merges are candidates, never a revert. One
// candidate is the culprit; with several, the newest is reverted and the pull request says which others share the range.
//
// Safety: one branch per culprit (auto-revert/<sha>) and a non-force push make a second revert of the same commit
// impossible, even for two runs racing; an existing pull request for that branch or a revert of the commit on main
// stops the run before it writes anything.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const BRANCH_PREFIX = "auto-revert/";
const LABEL = "auto-revert";
const HISTORY_LIMIT = 60;

const MERGE_SUBJECT = /^Merge pull request #(\d+) from ([^\s/]+)\/(\S+)/;
const SQUASH_SUBJECT = /\(#(\d+)\)$/;

/**
 * The pull request a first-parent commit merged, or null for any other commit (a release commit, a direct push).
 * @param {{ sha: string, parents: string[], subject: string }} commit
 * @returns {{ sha: string, pr: number, branch: string|null, merge: boolean, revert: boolean, subject: string }|null}
 */
function pullRequestMerge(commit) {
	const merge = commit.parents.length > 1 ? MERGE_SUBJECT.exec(commit.subject) : null;
	const squash = merge ? null : SQUASH_SUBJECT.exec(commit.subject);
	if (!merge && !squash) return null;
	const branch = merge ? merge[3] : null;
	const revert = commit.subject.startsWith('Revert "') || (branch?.startsWith(BRANCH_PREFIX) ?? false);
	return { sha: commit.sha, pr: Number((merge ?? squash)[1]), branch, merge: Boolean(merge), revert, subject: commit.subject };
}

/**
 * Decides which merge to revert for a red CI run on `history[0]`.
 * @param {{
 *   history: Array<{ sha: string, parents: string[], subject: string }>,  first-parent commits, the red one first
 *   conclusions: Record<string, string>,  the latest settled CI conclusion per commit ("success" | "failure")
 * }} input
 * @returns {{ action: "skip", reason: string } | {
 *   action: "revert", culprit: NonNullable<ReturnType<typeof pullRequestMerge>>, others: number[], range: string[],
 *   lastGreen: string, reason: string
 * }}
 */
export function selectCulprit({ history, conclusions }) {
	if (history.length === 0) return { action: "skip", reason: "no history to walk" };
	const range = [history[0]];
	let lastGreen = null;
	for (const commit of history.slice(1)) {
		const conclusion = conclusions[commit.sha];
		if (conclusion === "success") {
			lastGreen = commit.sha;
			break;
		}
		if (conclusion === "failure") {
			return { action: "skip", reason: `main was already red at ${commit.sha.slice(0, 12)}; that red run owns the revert` };
		}
		range.push(commit);
	}
	if (lastGreen === null) {
		return { action: "skip", reason: `no green CI run in the last ${history.length} main commits; a human has to bisect` };
	}
	const merges = range.map(pullRequestMerge).filter((merge) => merge !== null);
	const candidates = merges.filter((merge) => !merge.revert);
	const span = `${range.length} commit(s) since the last green run on ${lastGreen.slice(0, 12)}`;
	if (candidates.length === 0) {
		const what = merges.length === 0 ? "no pull request merge" : "only reverts";
		return { action: "skip", reason: `${span} hold ${what}; nothing to revert` };
	}
	const [culprit, ...rest] = candidates;
	const others = rest.map((merge) => merge.pr);
	const reason = others.length === 0
		? `#${culprit.pr} is the only pull request merged in the ${span}`
		: `${candidates.length} pull requests merged in the ${span}; reverting the newest, #${culprit.pr} (also in range: ${others.map((pr) => `#${pr}`).join(", ")})`;
	return { action: "revert", culprit, others, range: range.map((commit) => commit.sha), lastGreen, reason };
}

/** The latest settled conclusion per commit, from workflow runs listed newest first. */
export function latestConclusions(runs) {
	const conclusions = {};
	for (const run of runs) {
		if (run.status !== "completed" || !["success", "failure"].includes(run.conclusion)) continue;
		conclusions[run.head_sha] ??= run.conclusion;
	}
	return conclusions;
}

function revertBody({ culprit, others, reason, runUrl, redSha }) {
	const lines = [
		`Automatic revert of #${culprit.pr} (${culprit.sha}).`,
		"",
		`The CI run on main for ${redSha} is red: ${runUrl}`,
		"",
		`Why this merge: ${reason}.`,
	];
	if (others.length > 0) {
		lines.push("", `If main stays red after this revert lands, the culprit is among ${others.map((pr) => `#${pr}`).join(", ")}.`);
	}
	lines.push("", "This pull request merges itself once its own CI is green. To land the change again, fix it and open a new pull request.");
	return lines.join("\n");
}

function originalComment({ revertUrl, runUrl, redSha, others }) {
	const lines = [
		`Main CI went red after this merge (${redSha.slice(0, 12)}): ${runUrl}`,
		"",
		`auto-revert opened ${revertUrl} to revert it; it merges once its own CI is green. Fix the change and open a new pull request to land it again.`,
	];
	if (others.length > 0) {
		lines.push("", `Other pull requests share the red range (${others.map((pr) => `#${pr}`).join(", ")}); this one was reverted because it is the newest.`);
	}
	return lines.join("\n");
}

/**
 * @param {{ RED_SHA?: string, RUN_URL?: string, GITHUB_REPOSITORY?: string }} env
 * @param {{
 *   git: (args: string[]) => string,   throws on a non-zero exit
 *   gh: (args: string[]) => string,    throws on a non-zero exit
 *   log: (line: string) => void,
 * }} io
 * @returns {{ outcome: "skipped" | "opened" | "conflict", reason: string, url?: string }}
 */
export function autoRevert(env, io) {
	const redSha = env.RED_SHA ?? "";
	const repo = env.GITHUB_REPOSITORY ?? "";
	const runUrl = env.RUN_URL ?? "";
	if (!/^[0-9a-f]{40}$/.test(redSha)) throw new Error(`RED_SHA must be a full commit sha, got ${JSON.stringify(redSha)}`);
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`GITHUB_REPOSITORY must be owner/name, got ${JSON.stringify(repo)}`);

	const history = io.git(["log", "--first-parent", `-n${HISTORY_LIMIT}`, "--format=%H%x1f%P%x1f%s", redSha])
		.trim().split("\n").filter(Boolean)
		.map((line) => {
			const [sha, parents, subject] = line.split("\x1f");
			return { sha, parents: parents.split(" ").filter(Boolean), subject };
		});
	const runs = JSON.parse(io.gh(["api", `repos/${repo}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=100`])).workflow_runs ?? [];
	const decision = selectCulprit({ history, conclusions: latestConclusions(runs) });
	io.log(`auto-revert: ${decision.reason}`);
	if (decision.action === "skip") return { outcome: "skipped", reason: decision.reason };

	const { culprit, others } = decision;
	const branch = `${BRANCH_PREFIX}${culprit.sha}`;
	const existing = JSON.parse(io.gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "url"]));
	if (existing.length > 0) {
		const reason = `a revert of ${culprit.sha.slice(0, 12)} already exists: ${existing[0].url}`;
		io.log(`auto-revert: ${reason}`);
		return { outcome: "skipped", reason };
	}
	if (io.git(["log", "--format=%H", "--grep", `This reverts commit ${culprit.sha}`, "origin/main"]).trim() !== "") {
		const reason = `main already carries a revert of ${culprit.sha.slice(0, 12)}`;
		io.log(`auto-revert: ${reason}`);
		return { outcome: "skipped", reason };
	}

	io.git(["switch", "-c", branch, "origin/main"]);
	try {
		io.git(["revert", "--no-edit", ...(culprit.merge ? ["-m", "1"] : []), culprit.sha]);
	} catch {
		try {
			io.git(["revert", "--abort"]);
		} catch {
			// Nothing to abort when the revert stopped before it started.
		}
		const reason = `#${culprit.pr} (${culprit.sha.slice(0, 12)}) does not revert cleanly on main`;
		io.gh(["pr", "comment", String(culprit.pr), "--repo", repo, "--body",
			`Main CI went red after this merge (${redSha.slice(0, 12)}): ${runUrl}\n\nauto-revert could not revert it: it no longer reverts cleanly on main. Fix main forward.`]);
		io.log(`auto-revert: ${reason}`);
		return { outcome: "conflict", reason };
	}
	try {
		// No --force: when the branch already exists, another run opened (or is opening) this revert.
		io.git(["push", "origin", `HEAD:refs/heads/${branch}`]);
	} catch {
		const reason = `${branch} already exists on origin; another run owns this revert`;
		io.log(`auto-revert: ${reason}`);
		return { outcome: "skipped", reason };
	}
	io.gh(["label", "create", LABEL, "--repo", repo, "--force", "--color", "B60205",
		"--description", "Automatic revert of a merge that turned main CI red"]);
	const title = `Revert #${culprit.pr}: main CI went red after it`;
	const url = io.gh(["pr", "create", "--repo", repo, "--base", "main", "--head", branch, "--title", title,
		"--label", LABEL, "--body", revertBody({ culprit, others, reason: decision.reason, runUrl, redSha })]).trim();
	io.gh(["pr", "merge", url, "--repo", repo, "--auto", "--merge"]);
	io.gh(["pr", "comment", String(culprit.pr), "--repo", repo, "--body", originalComment({ revertUrl: url, runUrl, redSha, others })]);
	io.log(`auto-revert: opened ${url}`);
	return { outcome: "opened", reason: decision.reason, url };
}

function command(name) {
	return (args) => execFileSync(name, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		const result = autoRevert(process.env, { git: command("git"), gh: command("gh"), log: (line) => console.log(line) });
		if (process.env.GITHUB_STEP_SUMMARY) {
			appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
				"## Auto-revert",
				"",
				"| Field | Value |",
				"| --- | --- |",
				`| Red commit | ${process.env.RED_SHA} |`,
				`| Outcome | ${result.outcome} |`,
				`| Reason | ${result.reason} |`,
				`| Revert PR | ${result.url ?? "-"} |`,
				"",
			].join("\n"));
		}
		// A merge that no longer reverts cleanly needs a person: the red run of this workflow is that signal.
		process.exitCode = result.outcome === "conflict" ? 1 : 0;
	} catch (error) {
		console.error(`auto-revert: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
