#!/usr/bin/env node
// senpi#7969: the auto-revert behind "PR CI green -> merge" must pick the merge that turned main red, never revert a
// revert, and never open a second revert for one merge. Every case runs on fixtures and a fake git/gh; nothing reaches
// the network.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { autoRevert, latestConclusions, selectCulprit } from "./auto-revert.mjs";

const scenarios = JSON.parse(readFileSync(new URL("./fixtures/auto-revert/scenarios.json", import.meta.url), "utf8"));

describe("selectCulprit", () => {
	for (const { name, history, conclusions, expect } of scenarios) {
		it(name, () => {
			const decision = selectCulprit({ history, conclusions });
			assert.equal(decision.action, expect.action, decision.reason);
			if (expect.action === "skip") {
				assert.match(decision.reason, new RegExp(expect.reason));
				return;
			}
			assert.equal(decision.culprit.pr, expect.pr);
			assert.deepEqual(decision.others, expect.others);
			assert.deepEqual(decision.range, expect.range);
		});
	}
});

describe("latestConclusions", () => {
	it("keeps the newest settled conclusion per commit and ignores cancelled or unfinished runs", () => {
		const runs = [
			{ head_sha: "a", status: "completed", conclusion: "cancelled" },
			{ head_sha: "a", status: "completed", conclusion: "success" },
			{ head_sha: "a", status: "completed", conclusion: "failure" },
			{ head_sha: "b", status: "in_progress", conclusion: null },
			{ head_sha: "c", status: "completed", conclusion: "failure" },
		];
		assert.deepEqual(latestConclusions(runs), { a: "success", c: "failure" });
	});
});

const RED = "b".repeat(40);
const GREEN = "1".repeat(40);
const CULPRIT = "a".repeat(40);
const HISTORY = [
	`${RED}\x1f${"0".repeat(40)} ${"9".repeat(40)}\x1fMerge pull request #102 from code-yeongyu/fix/b`,
	`${CULPRIT}\x1f${"0".repeat(40)} ${"8".repeat(40)}\x1fMerge pull request #101 from code-yeongyu/fix/a`,
	`${GREEN}\x1f${"0".repeat(40)}\x1fMerge pull request #100 from code-yeongyu/fix/green`,
].join("\n");

/** A fake git/gh that records every call; `fail` names the commands that exit non-zero. */
function fakeIo({ existingPrs = [], revertedOnMain = false, fail = [], runs } = {}) {
	const calls = [];
	const record = (tool) => (args) => {
		calls.push([tool, ...args]);
		const key = `${tool} ${args[0]}`;
		if (fail.includes(key)) throw new Error(`${key} failed`);
		if (tool === "git" && args[0] === "log" && args[1] === "--first-parent") return HISTORY;
		if (tool === "git" && args[0] === "log") return revertedOnMain ? "f".repeat(40) : "";
		if (tool === "gh" && args[0] === "api") {
			return JSON.stringify({ workflow_runs: runs ?? [
				{ head_sha: RED, status: "completed", conclusion: "failure" },
				{ head_sha: GREEN, status: "completed", conclusion: "success" },
			] });
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "list") return JSON.stringify(existingPrs);
		if (tool === "gh" && args[0] === "pr" && args[1] === "create") return "https://github.com/o/r/pull/200\n";
		return "";
	};
	return { calls, io: { git: record("git"), gh: record("gh"), log: () => {} } };
}

const ENV = { RED_SHA: RED, RUN_URL: "https://github.com/o/r/actions/runs/7", GITHUB_REPOSITORY: "o/r" };
const writes = (calls) => calls.filter(([tool, a, b]) =>
	(tool === "git" && ["switch", "revert", "push"].includes(a)) || (tool === "gh" && a === "pr" && ["create", "merge", "comment"].includes(b)));

describe("autoRevert", () => {
	it("reverts the newest merge on a branch named after it, labels it, enables auto-merge and tells the original PR", () => {
		const { calls, io } = fakeIo();
		const result = autoRevert(ENV, io);
		assert.equal(result.outcome, "opened");
		const branch = `auto-revert/${RED}`;
		assert.deepEqual(writes(calls).map((call) => call.slice(0, 3)), [
			["git", "switch", "-c"], ["git", "revert", "--no-edit"], ["git", "push", "origin"],
			["gh", "pr", "create"], ["gh", "pr", "merge"], ["gh", "pr", "comment"],
		]);
		assert.deepEqual(calls.find(([, a]) => a === "revert"), ["git", "revert", "--no-edit", "-m", "1", RED]);
		assert.ok(calls.some((call) => call.join(" ") === `git push origin HEAD:refs/heads/${branch}`), "never a force push");
		const create = calls.find(([tool, a, b]) => tool === "gh" && a === "pr" && b === "create");
		assert.equal(create[create.indexOf("--label") + 1], "auto-revert");
		assert.match(create[create.indexOf("--body") + 1], /also in range: #101|culprit is among #101/);
		assert.deepEqual(calls.find(([, a, b]) => a === "pr" && b === "merge").slice(3), ["https://github.com/o/r/pull/200", "--repo", "o/r", "--auto", "--merge"]);
		assert.equal(calls.find(([, a, b]) => a === "pr" && b === "comment")[3], "102");
	});

	it("writes nothing when a revert pull request for the culprit already exists", () => {
		const { calls, io } = fakeIo({ existingPrs: [{ url: "https://github.com/o/r/pull/150" }] });
		assert.equal(autoRevert(ENV, io).outcome, "skipped");
		assert.deepEqual(writes(calls), []);
	});

	it("writes nothing when main already carries a revert of the culprit", () => {
		const { calls, io } = fakeIo({ revertedOnMain: true });
		assert.equal(autoRevert(ENV, io).outcome, "skipped");
		assert.deepEqual(writes(calls), []);
	});

	it("opens no pull request when another run pushed the branch first", () => {
		const { calls, io } = fakeIo({ fail: ["git push"] });
		assert.equal(autoRevert(ENV, io).outcome, "skipped");
		assert.ok(!calls.some(([tool, a, b]) => tool === "gh" && a === "pr" && ["create", "merge", "comment"].includes(b)));
	});

	it("reports a conflict on the original pull request and opens nothing", () => {
		const { calls, io } = fakeIo({ fail: ["git revert"] });
		assert.equal(autoRevert(ENV, io).outcome, "conflict");
		assert.ok(!calls.some(([, a]) => a === "push"));
		const comment = calls.find(([, a, b]) => a === "pr" && b === "comment");
		assert.equal(comment[3], "102");
		assert.match(comment.at(-1), /could not revert it/);
	});

	it("does nothing when main was already red before this run", () => {
		const { calls, io } = fakeIo({ runs: [
			{ head_sha: RED, status: "completed", conclusion: "failure" },
			{ head_sha: CULPRIT, status: "completed", conclusion: "failure" },
			{ head_sha: GREEN, status: "completed", conclusion: "success" },
		] });
		assert.equal(autoRevert(ENV, io).outcome, "skipped");
		assert.deepEqual(writes(calls), []);
	});

	it("refuses a malformed red sha before touching git", () => {
		const { calls, io } = fakeIo();
		assert.throws(() => autoRevert({ ...ENV, RED_SHA: "main" }, io), /RED_SHA/);
		assert.deepEqual(calls, []);
	});
});
