#!/usr/bin/env node

// The CI checkpoint (senpi#7914): a newer main push replaces a CI run still waiting in the queue (senpi#7910), so the
// latest main commit may be left without a settled "Check and test". Every 30 minutes ci-checkpoint.yml asks this script
// whether the main head needs a run, and dispatches ci.yml on main only then. The schedule used to live in ci.yml and
// ran the full set on every tick: 48 of 49 ticks in one day re-tested a head that already had a CI run (senpi#8348).

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// A run that ended this way proves nothing about the commit: a newer push or a dispatch replaced it.
const SUPERSEDED_CONCLUSIONS = new Set(["cancelled", "skipped", "stale"]);
// A run in these states still waits for its concurrency group, so a newer run in that group replaces it before any job
// starts. Only ci.yml's main-checkpoint group (schedule, dispatch on main) is out of a main push's reach; a pending push
// run is replaced by the next merge, and counting it let successive merges skip every checkpoint (senpi#7914).
const WAITING_FOR_GROUP = new Set(["requested", "pending"]);
const CHECKPOINT_EVENTS = new Set(["schedule", "workflow_dispatch"]);

/** Whether a run settles the commit: it finished without being superseded, or nothing can replace it any more. */
function covers(run) {
	if (run.status === "completed") return !SUPERSEDED_CONCLUSIONS.has(run.conclusion ?? "");
	return !WAITING_FOR_GROUP.has(run.status) || CHECKPOINT_EVENTS.has(run.event);
}

/**
 * @param {string} sha  the main head
 * @param {Array<{ id: number, event: string, status: string, conclusion: string | null }>} runs  ci.yml's runs at that sha
 * @returns {{ dispatch: boolean, reason: string }}
 */
export function decideCheckpoint(sha, runs) {
	const short = sha.slice(0, 12);
	const covering = runs.find(covers);
	if (covering) {
		const state = covering.status === "completed" ? covering.conclusion : covering.status;
		return { dispatch: false, reason: `${short} already has CI run ${covering.id} (${covering.event}, ${state})` };
	}
	if (runs.length === 0) return { dispatch: true, reason: `${short} has no CI run` };
	const states = runs.map((run) => (run.status === "completed" ? run.conclusion : `${run.event} ${run.status}`));
	return { dispatch: true, reason: `every CI run of ${short} was superseded or can still be replaced (${states.join(", ")})` };
}

function gh(args) {
	return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

function main() {
	const repo = process.env.GITHUB_REPOSITORY;
	if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
	const sha = gh(["api", `repos/${repo}/commits/main`, "--jq", ".sha"]);
	const runs = JSON.parse(
		gh(["api", `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`, "--jq", "[.workflow_runs[] | {id, event, status, conclusion}]"]),
	);
	const decision = decideCheckpoint(sha, runs);
	console.log(`${decision.dispatch ? "dispatch" : "skip"}: ${decision.reason}`);
	if (decision.dispatch) gh(["workflow", "run", "ci.yml", "--repo", repo, "--ref", "main"]);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## CI checkpoint\n- ${decision.dispatch ? "Dispatched ci.yml on main" : "Skipped"}: ${decision.reason}\n`);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
