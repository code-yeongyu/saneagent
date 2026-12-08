import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);

// senpi#2039: validate the configuration consumed by Vitest, not a second policy implementation.
describe("codemode CI worker policy", () => {
	it.each([
		{ flag: "CI", value: "1", budget: undefined, maxWorkers: 2 },
		{ flag: "GITHUB_ACTIONS", value: "true", budget: undefined, maxWorkers: 2 },
		{ flag: undefined, value: undefined, budget: undefined, maxWorkers: null },
		// senpi#8011: a heavy-run budget lowers the CI bound and never raises it.
		{ flag: "CI", value: "true", budget: "8", maxWorkers: 2 },
		{ flag: "CI", value: "true", budget: "1", maxWorkers: 1 },
		{ flag: undefined, value: undefined, budget: "3", maxWorkers: 3 },
	])("uses the worker bound for $flag with budget $budget", async ({ flag, value, budget, maxWorkers }) => {
		// Given: each config import runs in a fresh process with explicit CI provenance and heavy-run budget.
		const env = { ...process.env };
		delete env.CI;
		delete env.GITHUB_ACTIONS;
		delete env.HEAVY_RUN_WORKERS;
		if (flag !== undefined && value !== undefined) env[flag] = value;
		if (budget !== undefined) env.HEAVY_RUN_WORKERS = budget;

		// When: the real config module is imported by the package's runtime.
		const { stdout } = await execute(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				`import config from "./vitest.config.ts";
console.log(JSON.stringify({
	maxWorkers: config.test.maxWorkers ?? null,
	testTimeout: config.test.testTimeout
}));`,
			],
			{ cwd: new URL("..", import.meta.url), env, timeout: 10000 },
		);

		// Then: CI is bounded while local defaults and all assertion deadlines stay intact.
		expect(JSON.parse(stdout)).toEqual({ maxWorkers, testTimeout: 30000 });
	});
});
