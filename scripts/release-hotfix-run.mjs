/**
 * The release job's half of the hotfix route (senpi#7839): build the hotfix tree before stamping, then scan, record and
 * push it after. `release.mjs` calls these in place of its main-only steps; the picks come from preflight.
 */

import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHotfixTree, HOTFIX_BRANCH_PREFIX, hotfixRecord, parsePicks } from "./release-hotfix.mjs";

/**
 * Check out the hotfix tree for the stamp, reinstalled and rebuilt on its own dependencies. A dry run builds the tree in
 * a throwaway worktree instead, so it proves the picks apply and prints the delta while the checkout stays as it was.
 * @returns {{base: string, baseSha: string, picks: Array<{number: number, sha: string}>, branch: string}}
 */
export function prepareHotfixCheckout({ base, picksText, version, dryRun, runCommand, capture, build, driftPaths, log }) {
	const picks = parsePicks(picksText);
	const branch = `${HOTFIX_BRANCH_PREFIX}${version}`;
	const dispatchSha = capture("git", ["rev-parse", "HEAD"]).trim();
	runCommand("git", ["fetch", "--force", "origin", "main", `refs/tags/${base}:refs/tags/${base}`]);
	for (const { number, sha } of picks) {
		try {
			runCommand("git", ["merge-base", "--is-ancestor", sha, "origin/main"]);
		} catch (error) {
			throw new Error(`#${number}'s merge commit ${sha.slice(0, 12)} is not on origin/main; a hotfix ships only what main has`, { cause: error });
		}
	}
	const baseSha = capture("git", ["rev-parse", `refs/tags/${base}^{commit}`]).trim();
	if (dryRun) {
		const dir = mkdtempSync(join(tmpdir(), "senpi-hotfix-"));
		try {
			runCommand("git", ["worktree", "add", "--detach", dir, baseSha]);
			const inTree = (fn) => (bin, args) => fn(bin, bin === "git" ? ["-C", dir, ...args] : args);
			buildHotfixTree({ base, picks, dispatchSha, branch: `${branch}-dry-run`, run: inTree(runCommand), capture: inTree(capture), log });
			log(`dry run: the hotfix delta\n${capture("git", ["-C", dir, "diff", "--stat", baseSha, "HEAD"])}`);
		} finally {
			runCommand("git", ["worktree", "remove", "--force", dir]);
			runCommand("git", ["branch", "-D", `${branch}-dry-run`]);
			rmSync(dir, { recursive: true, force: true });
		}
		return { base, baseSha, picks, branch };
	}
	buildHotfixTree({ base, picks, dispatchSha, branch, run: runCommand, capture, log });
	log("reinstalling and rebuilding the hotfix tree on its own dependencies");
	runCommand("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"]);
	build();
	runCommand("git", ["checkout", "--", ...driftPaths]);
	return { base, baseSha, picks, branch };
}

/**
 * After the stamp: scan the whole delta for secrets, write the record, push the hotfix branch and the tag. main is never
 * pushed. A dry run previews the push and skips the scan (nothing was committed to scan).
 */
export function finishHotfix({ hotfix, version, dryRun, runCommand, capture, gitPush, log, dryRunLog, env }) {
	if (dryRun) {
		dryRunLog(`gitleaks git --log-opts=${hotfix.baseSha.slice(0, 12)}..HEAD`);
	} else {
		log(`secret scan of the hotfix delta ${hotfix.base}..HEAD`);
		try {
			runCommand("gitleaks", ["git", "--no-banner", "--redact", `--log-opts=${hotfix.baseSha}..HEAD`, "."]);
		} catch (error) {
			throw new Error(`gitleaks found a secret (or could not run) in ${hotfix.base}..HEAD; nothing was pushed`, { cause: error });
		}
	}
	const diffStat = dryRun ? "(dry run: see the delta above)" : capture("git", ["diff", "--stat", hotfix.baseSha, "HEAD"]);
	const record = hotfixRecord({
		base: hotfix.base,
		picks: hotfix.picks,
		version,
		diffStat,
		reason: env.HOTFIX_REASON,
		incident: env.HOTFIX_INCIDENT,
		actor: env.GITHUB_TRIGGERING_ACTOR,
	});
	log(record);
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, record);
	gitPush(hotfix.branch, dryRun);
	gitPush(`v${version}`, dryRun);
}
