/**
 * The emergency hotfix route of publish-npm.yml (senpi#7839): release the last published tag plus already-merged fix
 * PRs, without certifying main's tip. Admission (preflight) resolves the PRs to their merge commits and refuses anything
 * that would ship code main does not have; the release job builds the hotfix tree from those commits, scans its delta for
 * secrets, stamps it and pushes only `hotfix/v<version>` and the tag. The tag push runs Build Binaries and the
 * publish-only run exactly as for a normal release (build, smoke on Linux/macOS/Windows, publish through OIDC).
 *
 * Every function takes its git, gh and registry access as arguments, so the tests drive them against a real temporary
 * repository and fake gh/registry answers.
 */

export const HOTFIX_BRANCH_PREFIX = "hotfix/v";
const MAX_HOTFIX_PRS = 20;
const TAG_RE = /^v\d{4}\.\d{1,2}\.\d{1,2}(-\d+)?$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The workflows a tag push and the publish-only run execute from the tag's own tree. The hotfix tree takes them, and
 * every script they reach, from the dispatch commit, so a hotfix of an old tag is released by today's release tooling.
 */
export const HOTFIX_TOOLING_WORKFLOWS = [
	".github/workflows/build-binaries.yml",
	".github/workflows/publish-npm.yml",
	".github/workflows/native-prebuilds.yml",
];

/** The gates a hotfix release does not run before publishing, printed in its record. */
export const HOTFIX_SKIPPED_GATES = [
	"main's macOS/Windows legs green (a hotfix does not certify main's tip)",
	"the release commit's hosted \"Check and test\" run or the forced suite (the full matrix runs on the hotfix branch after the push)",
	"main's changelog and merge-back (main already has the picked PRs)",
];

/** `"7836, 7840 7841"` -> `[7836, 7840, 7841]`; throws on anything that is not a list of PR numbers. */
export function parseHotfixPrs(text) {
	const tokens = String(text ?? "")
		.split(/[\s,]+/)
		.map((token) => token.replace(/^#/, ""))
		.filter(Boolean);
	if (tokens.length === 0) throw new Error("hotfix_prs is empty: name the merged pull requests to ship, e.g. 7836 or 7836,7840");
	const bad = tokens.filter((token) => !/^[1-9]\d*$/.test(token));
	if (bad.length > 0) throw new Error(`hotfix_prs must be pull request numbers separated by commas or spaces; not a number: ${bad.join(", ")}`);
	const numbers = [...new Set(tokens.map(Number))];
	if (numbers.length > MAX_HOTFIX_PRS) {
		throw new Error(`hotfix_prs names ${numbers.length} pull requests; a hotfix ships at most ${MAX_HOTFIX_PRS} (cut a normal release instead)`);
	}
	return numbers;
}

/**
 * Admission of a hotfix dispatch, all refusals at once. Resolves the base tag (the input, else npm `latest`) and each PR
 * to its merge commit, ordered as main merged them.
 * @param {{
 *   base: string|undefined, prs: string,
 *   latestPublished: () => string|null,
 *   published: (version: string) => boolean,
 *   tagCommit: (tag: string) => string|null,
 *   pullRequest: (number: number) => {state: string, baseRefName: string, mergeCommit: {oid: string}|null, mergedAt: string|null},
 *   onMain: (sha: string) => boolean,
 * }} deps
 * @returns {{base: string, baseSha: string, picks: Array<{number: number, sha: string}>, refusals: string[]}}
 */
export function admitHotfix(deps) {
	const refusals = [];
	const attempt = (check) => {
		try {
			check();
		} catch (error) {
			refusals.push(error instanceof Error ? error.message : String(error));
		}
	};

	let base = deps.base?.trim() || "";
	let baseSha = "";
	attempt(() => {
		if (base === "") {
			const latest = deps.latestPublished();
			if (!latest) throw new Error("could not read the npm latest version of @code-yeongyu/senpi; pass hotfix_base explicitly");
			base = `v${latest}`;
		}
		if (!TAG_RE.test(base)) throw new Error(`hotfix_base ${JSON.stringify(base)} is not a release tag like v2026.11.30 or v2026.11.30-2`);
		if (!deps.published(base.slice(1))) {
			throw new Error(`hotfix_base ${base} is not published on npm; a hotfix starts from a release users already run`);
		}
		baseSha = deps.tagCommit(base) ?? "";
		if (!FULL_SHA.test(baseSha)) throw new Error(`tag ${base} does not exist on origin`);
	});

	const picks = [];
	let numbers = [];
	attempt(() => {
		numbers = parseHotfixPrs(deps.prs);
	});
	for (const number of numbers) {
		attempt(() => {
			const pr = deps.pullRequest(number);
			if (pr.state !== "MERGED") throw new Error(`#${number} is ${pr.state.toLowerCase()}, not merged; a hotfix ships only pull requests main already has`);
			if (pr.baseRefName !== "main") throw new Error(`#${number} was merged into ${pr.baseRefName}, not main`);
			const sha = pr.mergeCommit?.oid ?? "";
			if (!FULL_SHA.test(sha)) throw new Error(`#${number} has no merge commit`);
			if (!deps.onMain(sha)) throw new Error(`#${number}'s merge commit ${sha.slice(0, 12)} is not on origin/main`);
			picks.push({ number, sha, mergedAt: pr.mergedAt ?? "" });
		});
	}
	picks.sort((left, right) => left.mergedAt.localeCompare(right.mergedAt));
	return { base, baseSha, picks: picks.map(({ number, sha }) => ({ number, sha })), refusals };
}

/** `7836=<sha>,7840=<sha>` as preflight writes it for the release job, and back. */
export function formatPicks(picks) {
	return picks.map(({ number, sha }) => `${number}=${sha}`).join(",");
}

export function parsePicks(text) {
	const picks = String(text ?? "")
		.split(",")
		.filter(Boolean)
		.map((entry) => {
			const match = /^([1-9]\d*)=([0-9a-f]{40})$/.exec(entry);
			if (!match) throw new Error(`--hotfix-picks entry ${JSON.stringify(entry)} is not <pr>=<40-hex sha>`);
			return { number: Number(match[1]), sha: match[2] };
		});
	if (picks.length === 0) throw new Error("--hotfix-picks is empty");
	return picks;
}

/**
 * Every file the tooling workflows run from the tree: the workflows, the `scripts/...` files they name, and the relative
 * imports of those scripts, transitively. Test files are left out. Read at `ref` through `show`.
 * @param {{ref: string, show: (ref: string, path: string) => string|null}} deps
 */
export function hotfixToolingPaths({ ref, show }) {
	const seen = new Set();
	const queue = [];
	const add = (path) => {
		if (seen.has(path) || /\.test(-support)?\.[cm]?[jt]s$/.test(path)) return;
		const text = show(ref, path);
		if (text === null) return;
		seen.add(path);
		queue.push([path, text]);
	};
	for (const workflow of HOTFIX_TOOLING_WORKFLOWS) add(workflow);
	while (queue.length > 0) {
		const [path, text] = queue.shift();
		if (path.endsWith(".yml")) {
			for (const match of text.matchAll(/\bscripts\/[A-Za-z0-9._/-]+\.(?:mjs|js|cjs|sh)\b/g)) add(match[0]);
			continue;
		}
		if (!/\.(?:mjs|js|cjs)$/.test(path)) continue;
		const dir = path.slice(0, path.lastIndexOf("/"));
		for (const match of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
			add(normalizePath(`${dir}/${match[1]}`));
		}
	}
	return [...seen].sort();
}

function normalizePath(path) {
	const parts = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return parts.join("/");
}

/**
 * Build the hotfix tree in the checkout: the base tag, each pick cherry-picked in merge order (`-m 1` for a merge
 * commit), then the release tooling from `dispatchSha` in one commit. A pick that does not apply aborts and fails with
 * the fallback named. Returns the paths the tooling commit changed.
 * @param {{base: string, picks: Array<{number: number, sha: string}>, dispatchSha: string, branch: string,
 *   run: (bin: string, args: string[]) => void, capture: (bin: string, args: string[]) => string, log: (line: string) => void}} deps
 */
export function buildHotfixTree({ base, picks, dispatchSha, branch, run, capture, log }) {
	log(`hotfix: ${branch} from ${base} plus ${picks.map(({ number }) => `#${number}`).join(", ")}`);
	run("git", ["checkout", "-B", branch, `refs/tags/${base}`]);
	for (const { number, sha } of picks) {
		const parents = capture("git", ["rev-list", "--parents", "-n", "1", sha]).trim().split(/\s+/).length - 1;
		const args = parents > 1 ? ["cherry-pick", "-m", "1", "-x", sha] : ["cherry-pick", "-x", sha];
		try {
			run("git", args);
		} catch (error) {
			try {
				run("git", ["cherry-pick", "--abort"]);
			} catch {
				// Nothing to abort when the pick failed before it started.
			}
			throw new Error(
				`#${number} (${sha.slice(0, 12)}) does not apply cleanly to ${base}. Push a hand-made backport as a hotfix/* branch off ${base} and release it with sha + ci_basis_receipt, or cut a normal release`,
				{ cause: error },
			);
		}
		log(`  picked #${number} (${sha.slice(0, 12)})`);
	}
	const show = (ref, path) => {
		try {
			return capture("git", ["show", `${ref}:${path}`]);
		} catch {
			return null;
		}
	};
	const tooling = hotfixToolingPaths({ ref: dispatchSha, show });
	run("git", ["checkout", dispatchSha, "--", ...tooling]);
	const changed = capture("git", ["diff", "--cached", "--name-only"]).split("\n").filter(Boolean);
	if (changed.length > 0) {
		run("git", ["commit", "-m", `hotfix: release tooling from main ${dispatchSha.slice(0, 12)}`]);
		log(`  release tooling from ${dispatchSha.slice(0, 12)}: ${changed.length} file(s)`);
	}
	return changed;
}

/** The hotfix's record for the run summary: base, picks, delta and the gates it skipped. */
export function hotfixRecord({ base, picks, version, diffStat, reason, incident, actor }) {
	return [
		`## Hotfix v${version}`,
		"",
		"| Field | Value |",
		"| --- | --- |",
		`| Actor | ${actor || "unknown"} |`,
		`| Reason | ${reason || "unset"} |`,
		`| Incident | ${incident || "unset"} |`,
		`| Base | ${base} |`,
		`| Pull requests | ${picks.map(({ number, sha }) => `#${number} (${sha.slice(0, 12)})`).join(", ")} |`,
		`| Branch | ${HOTFIX_BRANCH_PREFIX}${version} |`,
		"",
		"Skipped before publish:",
		...HOTFIX_SKIPPED_GATES.map((gate) => `- ${gate}`),
		"",
		"```",
		diffStat.trim(),
		"```",
		"",
	].join("\n");
}
