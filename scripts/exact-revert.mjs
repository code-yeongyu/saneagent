// senpi#7969: recognises a pull request that is nothing but `git revert` of one commit already on its base, the shape
// auto-revert.yml opens when a merge turns main red. Such a PR restores code the reverted merge's own gate run already
// judged, so the changelog gate accepts it without new changelog or changes.md entries. A pending fragment
// (changes/unreleased/) the merge added is deleted by the revert when the release has not compiled it yet, and is gone
// already when it has, so fragment paths are left out of the comparison.

import { spawnSync } from "node:child_process";

const REVERTS = /^This reverts commit ([0-9a-f]{40})\b/m;
const OUTSIDE_FRAGMENTS = ["--", ".", ":(exclude)changes/unreleased"];

/** @typedef {(args: string[], input?: string) => { status: number, stdout: string }} Git */

/** @type {Git} */
const localGit = (args, input) => {
	const result = spawnSync("git", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
	if (result.error) throw result.error;
	return { status: result.status ?? 1, stdout: result.stdout };
};

/** The sha in a `git revert` message ("This reverts commit <sha>."), or null. */
function revertedSha(message) {
	return REVERTS.exec(message)?.[1] ?? null;
}

function out(git, args, input) {
	const result = git(args, input);
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed`);
	return result.stdout;
}

function patchId(git, diff) {
	if (diff.trim() === "") return "";
	return out(git, ["patch-id", "--stable"], diff).split(" ")[0];
}

/**
 * The commit `head` exactly reverts, or null. `head`'s message must name a commit `base` contains, and the diff from
 * `base` to `head` outside changes/unreleased/ must be that commit's first-parent diff inverted (compared
 * by `git patch-id --stable`, which ignores line offsets, so later unrelated main commits do not matter).
 * @param {string} base
 * @param {string} head
 * @param {Git} [git]
 * @returns {string|null}
 */
export function exactRevertOf(base, head, git = localGit) {
	const reverted = revertedSha(out(git, ["log", "-1", "--format=%B", head]));
	if (!reverted) return null;
	if (git(["merge-base", "--is-ancestor", reverted, base]).status !== 0) return null;
	const undo = patchId(git, out(git, ["diff", reverted, `${reverted}^1`, ...OUTSIDE_FRAGMENTS]));
	const pr = patchId(git, out(git, ["diff", base, head, ...OUTSIDE_FRAGMENTS]));
	return undo !== "" && undo === pr ? reverted : null;
}
