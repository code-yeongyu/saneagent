#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { cappedRunnerArguments, vitestMaxWorkers, workerBudget } from "./heavy-run-workers.mjs";
import { MIN_PARALLELISM_FOR_SECOND_LANE } from "./run-workspaces-lanes.mjs";
import { createFixture, driverPath, writeManifest } from "./run-workspaces.test-support.mjs";

// Each workspace's test script records the HEAVY_RUN_WORKERS value it was given.
const RECORD_SOURCE = `require("node:fs").writeFileSync(process.argv[2], process.env.HEAVY_RUN_WORKERS ?? "unset");\n`;

async function recordingFixture(names) {
	const fixture = await createFixture({ workspaces: ["packages/*"], packages: {} });
	const dir = fixture.root.replaceAll("\\", "/");
	await writeFile(join(fixture.root, "record.cjs"), RECORD_SOURCE);
	for (const name of names) {
		await writeManifest(fixture.root, `packages/${name}`, {
			name: `@fixture/${name}`,
			version: "1.0.0",
			private: true,
			scripts: { test: `node "${dir}/record.cjs" "${dir}/${name}.budget"` },
		});
	}
	const budgets = () => Promise.all(names.map((name) => readFile(join(fixture.root, `${name}.budget`), "utf8")));
	return { ...fixture, budgets };
}

function runAlongside(fixture, budget) {
	const env = { ...process.env, RUN_WORKSPACES_PARALLELISM: String(MIN_PARALLELISM_FOR_SECOND_LANE) };
	delete env.HEAVY_RUN_WORKERS;
	if (budget !== undefined) env.HEAVY_RUN_WORKERS = budget;
	return spawnSync(process.execPath, [driverPath, "--alongside", "packages/z", "test"], {
		cwd: fixture.root,
		encoding: "utf8",
		env,
	});
}

describe("heavy-run worker budget", () => {
	it("reads only a positive integer HEAVY_RUN_WORKERS", () => {
		assert.equal(workerBudget({ HEAVY_RUN_WORKERS: "4" }), 4);
		assert.equal(workerBudget({ HEAVY_RUN_WORKERS: " 12 " }), 12);
		for (const value of [undefined, "", "0", "-2", "2.5", "four", "4x"]) {
			assert.equal(workerBudget({ HEAVY_RUN_WORKERS: value }), undefined, String(value));
		}
	});

	it("lowers a Vitest config's own bound to the budget and never raises it", () => {
		assert.equal(vitestMaxWorkers(2, { HEAVY_RUN_WORKERS: "8" }), 2);
		assert.equal(vitestMaxWorkers(2, { HEAVY_RUN_WORKERS: "1" }), 1);
		assert.equal(vitestMaxWorkers(undefined, { HEAVY_RUN_WORKERS: "3" }), 3);
		assert.equal(vitestMaxWorkers(2, {}), 2);
		assert.equal(vitestMaxWorkers(undefined, {}), undefined);
	});

	it("adds each runner's own worker cap and leaves runners unchanged without a budget", () => {
		// Vitest gets no inserted flag: a CLI --maxWorkers replaces the config's own bound (senpi#8391).
		assert.deepEqual(cappedRunnerArguments("vitest", ["--run"], 2), ["--run"]);
		assert.deepEqual(cappedRunnerArguments("node", ["--test", "--import", "tsx", "a.test.ts"], 3), [
			"--test",
			"--test-concurrency=3",
			"--import",
			"tsx",
			"a.test.ts",
		]);
		assert.deepEqual(cappedRunnerArguments("bun", ["test", "--isolate"], 2), ["test", "--isolate"]);
		// A worker flag the caller passed is lowered to the budget, never repeated (Vitest refuses a second one).
		assert.deepEqual(cappedRunnerArguments("vitest", ["--run", "--maxWorkers=1", "x"], 4), ["--run", "--maxWorkers=1", "x"]);
		assert.deepEqual(cappedRunnerArguments("vitest", ["--maxWorkers", "8", "--run"], 4), ["--maxWorkers=4", "--run"]);
		assert.deepEqual(cappedRunnerArguments("node", ["--test", "--test-concurrency=9", "a.mjs"], 3), [
			"--test",
			"--test-concurrency=3",
			"a.mjs",
		]);
		assert.deepEqual(cappedRunnerArguments("vitest", ["--run"], undefined), ["--run"]);
		assert.deepEqual(cappedRunnerArguments("node", ["--test", "a.test.mjs"], undefined), ["--test", "a.test.mjs"]);
	});

	it("splits HEAVY_RUN_WORKERS=4 between the two lanes so the run stays within 4 workers", async () => {
		const fixture = await recordingFixture(["a", "z"]);
		try {
			const result = runAlongside(fixture, "4");
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /runs alongside the other workspaces/);
			const budgets = (await fixture.budgets()).map(Number);
			assert.deepEqual(budgets, [2, 2]);
			assert.ok(budgets.reduce((sum, share) => sum + share, 0) <= 4);
		} finally {
			await fixture.dispose();
		}
	});

	it("runs one lane with the whole budget when the budget leaves no room for a second lane", async () => {
		const fixture = await recordingFixture(["a", "z"]);
		try {
			const result = runAlongside(fixture, "1");
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /HEAVY_RUN_WORKERS=1 leaves no room for a second lane/);
			assert.deepEqual(await fixture.budgets(), ["1", "1"]);
		} finally {
			await fixture.dispose();
		}
	});

	it("keeps today's two lanes and passes no budget when HEAVY_RUN_WORKERS is unset", async () => {
		const fixture = await recordingFixture(["a", "z"]);
		try {
			const result = runAlongside(fixture, undefined);
			assert.equal(result.status, 0, result.stdout + result.stderr);
			assert.match(result.stdout, /runs alongside the other workspaces/);
			assert.deepEqual(await fixture.budgets(), ["unset", "unset"]);
		} finally {
			await fixture.dispose();
		}
	});
});
