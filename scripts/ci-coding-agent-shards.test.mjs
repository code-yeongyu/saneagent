#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { configDefaults } from "vitest/config";
import { BaseSequencer } from "vitest/node";
import { parse } from "yaml";
import { balanceShards, verifyCoverage } from "./ci-coding-agent-shards.mjs";
import { measureShard, SHARD_BUDGET_SECONDS } from "./ci-shard-budget.mjs";

const workflow = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
const job = workflow.jobs["test-coding-agent"];
const indices = job.strategy.matrix.shard;
const command = job.steps.find((step) => step.name === "Test shard").run;
const count = Number(command.match(/--shard=\$\{\{ matrix\.shard \}\}\/(\d+)/)[1]);
const root = fileURLToPath(new URL("../packages/coding-agent/", import.meta.url));
const files = globSync(configDefaults.include, {
	cwd: root,
	exclude: [...configDefaults.exclude, "test/manual-qa/**"],
}).map((file) => ({ moduleId: join(root, file) }));

const shard = (index, input = files) =>
	new BaseSequencer({ config: { root, shard: { index, count } } }).shard(input);

// senpi#4131: exercise the real Vitest partition used by the workflow, without running the suites.
test("the CI matrix schedules every partition with the existing timeout", () => {
	assert.deepEqual(indices, Array.from({ length: count }, (_, index) => index + 1));
	assert.equal(job.name, `Test (coding-agent \${{ matrix.shard }}/${count})`);
	// senpi#8254: the shared plan and every runner must agree or PlannedSequencer refuses the entire matrix.
	assert.equal(Number(workflow.jobs["build-coding-agent"].env.CODING_AGENT_SHARD_COUNT), count);
	assert.equal(job["timeout-minutes"], 30);
	assert.equal(job.steps.find((step) => step.name === "Test shard")["timeout-minutes"], 25);
	assert.equal(workflow.jobs["check-and-test"].name, "Check and test");
	assert.ok(workflow.jobs["check-and-test"].needs.includes("test-coding-agent"));
});

// senpi#8254: main run 47791805896 spent 7045 s across ten passing `Test shard` steps; the slowest took
// 963 s and failed the unchanged 900 s budget. Preserve the existing 15% projected headroom requirement.
// Scaling the observed slowest/mean ratio is an estimate; the per-shard budget step measures every real run.
const MEASURED_SHARD_STEP_SECONDS = 7045;
const MEASURED_SLOWEST_TO_MEAN = (963 * 10) / MEASURED_SHARD_STEP_SECONDS;

test("the shard count keeps the measured suite inside the per-shard budget", () => {
	const slowest = (MEASURED_SHARD_STEP_SECONDS / count) * MEASURED_SLOWEST_TO_MEAN;
	assert.ok(slowest <= SHARD_BUDGET_SECONDS * 0.85, `${count} shards: slowest projected ${Math.round(slowest)} s`);
});

test("every shard measures its own run against the budget after its tests", () => {
	assert.equal(SHARD_BUDGET_SECONDS, 900);
	const names = job.steps.map((step) => step.name);
	const tests = names.indexOf("Test shard");
	// The clock starts right before the tests, so a slow apt mirror or download cannot spend the budget.
	assert.equal(names[tests - 1], "Start the shard budget clock");
	assert.match(job.steps[tests - 1].run, /SHARD_BUDGET_STARTED=\$\(date \+%s\)" >> "\$GITHUB_ENV"/);
	const budget = job.steps[tests + 1];
	assert.equal(budget.name, "Shard time budget");
	assert.equal(budget.if, undefined);
	assert.equal(budget.run, "node scripts/ci-shard-budget.mjs");
	assert.equal(budget.env.SHARD_LABEL, job.name);
});

test("the budget check fails a shard that ran as long as main's slowest four-way shard", () => {
	// Main run 41947601029: `Test (coding-agent 2/4)` job ran 1550 s.
	assert.deepEqual(measureShard({ startedAt: 1_000, now: 2_550 }), { elapsed: 1550, budgetSeconds: 900, over: true });
	assert.equal(measureShard({ startedAt: 1_000, now: 1_900 }).over, false);
	assert.throws(() => measureShard({ startedAt: Number.NaN, now: 1 }), /epoch second/);
	const ran = (startedAt) =>
		spawnSync(process.execPath, [fileURLToPath(new URL("./ci-shard-budget.mjs", import.meta.url))], {
			env: { ...process.env, SHARD_BUDGET_STARTED: String(startedAt), SHARD_LABEL: "Test (coding-agent 2/4)" },
			encoding: "utf8",
		});
	const over = ran(Math.floor(Date.now() / 1000) - 1550);
	assert.equal(over.status, 1);
	assert.match(over.stdout, /^::error::Test \(coding-agent 2\/4\) ran 155\d s, over its 900 s budget \(senpi#5855\)/);
	const under = ran(Math.floor(Date.now() / 1000) - 60);
	assert.equal(under.status, 0, under.stdout);
});

test("every discovered coding-agent test belongs to exactly one scheduled shard", async () => {
	assert.ok(files.length > 0);
	const shards = await Promise.all(indices.map((index) => shard(index)));
	const assigned = shards.flat().map((file) => file.moduleId);
	assert.equal(assigned.length, files.length);
	assert.equal(new Set(assigned).size, files.length);
	assert.deepEqual(assigned.sort(), files.map((file) => file.moduleId).sort());
	const sizes = shards.map((part) => part.length);
	assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
});

test("shard membership is deterministic regardless of discovery order", async () => {
	for (const index of indices) {
		assert.deepEqual(await shard(index), await shard(index, [...files].reverse()));
	}
});

test("duration balancing assigns longest work first to the lightest shard with a median for new files", () => {
	const durations = new Map([
		["heavy", 10],
		["medium", 6],
		["light", 2],
		["deleted", 1_000],
	]);
	const input = ["new-b", "light", "new-a", "heavy", "medium"];
	const expected = [
		["heavy", "new-b"],
		["medium", "new-a", "light"],
	];
	assert.deepEqual(balanceShards(input, durations, 2), expected);
	assert.deepEqual(balanceShards([...input].reverse(), durations, 2), expected);
});

test("duration balancing requests Vitest hash fallback when no current files have timings", () => {
	assert.equal(balanceShards(["first", "second"], new Map([["deleted", 10]]), 2), null);
});

test("coverage accepts only a partition of the discovered file identities", () => {
	verifyCoverage(["a", "b", "c"], [["c", "a"], ["b"]]);
	for (const [shards, diagnostic] of [
		[[["a"], ["c"]], /Missing \(1\): b/],
		[[["a", "b"], ["c", "a"]], /Duplicate \(1\): a/],
		[[["a", "b", "b"], ["c"]], /Duplicate \(1\): b/],
		[[["a", "b"], ["c", "foreign"]], /Unexpected \(1\): foreign/],
	]) {
		assert.throws(() => verifyCoverage(["a", "b", "c"], shards), diagnostic);
	}
});

// senpi#4131: dependency downloads must not consume a shard's entire job budget.
test("every CI apt step has a short budget and uses the shared installer", () => {
	const aptJobs = ["check", "test-coding-agent", "grep-native-contract", "test-workspaces", "test-scripts"];
	for (const name of aptJobs) {
		const step = workflow.jobs[name].steps.find((entry) => entry.name === "Install system dependencies");
		assert.equal(step["timeout-minutes"], 5, name);
		assert.equal(step.uses, "./.github/actions/install-ci-system-deps", name);
		assert.match(step.with.packages, /\bripgrep\b/, name);
	}
});
