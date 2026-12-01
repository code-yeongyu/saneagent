// Per-run test-worker budget from the fleet's heavy-run wrapper.
//
// A shared build host runs several heavy jobs at once, one per slot, and its
// wrapper exports HEAVY_RUN_WORKERS: the number of test workers this one job may
// keep busy. Left alone, a whole-suite run starts every runner at its default
// pool size (about one worker per core), once per concurrent workspace lane, and
// one job alone oversubscribes the host. When the variable holds a positive
// integer, run-workspaces.mjs divides it between the lanes it runs at once
// (passing each child its share under the same name), and run-tests.mjs turns the
// share it receives into the runner's own worker flag. Unset or not a positive
// integer, nothing changes: CI and developer machines keep the runners' defaults.

import { basename } from "node:path";

export const WORKER_BUDGET_VARIABLE = "HEAVY_RUN_WORKERS";

/** The budget when the variable holds a positive integer, else undefined (no cap). */
export function workerBudget(env = process.env) {
	const value = env[WORKER_BUDGET_VARIABLE]?.trim();
	return value && /^[1-9]\d*$/.test(value) ? Number(value) : undefined;
}

/** The child environment for `lanes` concurrent children: each gets an equal share, at least one worker. */
export function laneEnv(env, budget, lanes) {
	if (budget === undefined) return env;
	return { ...env, [WORKER_BUDGET_VARIABLE]: String(Math.max(1, Math.floor(budget / lanes))) };
}

/**
 * The runner arguments with the runner's own worker cap added. Vitest takes
 * `--maxWorkers`; `node --test` takes `--test-concurrency` before its file list.
 * Every other runner here (`bun test` without `--parallel`) runs its files in one
 * process already and is left unchanged.
 */
export function cappedRunnerArguments(runner, args, budget) {
	if (budget === undefined) return args;
	if (runner === "vitest") return [...args, `--maxWorkers=${budget}`];
	const testFlag = args.indexOf("--test");
	if (basename(runner, ".exe") === "node" && testFlag >= 0) {
		return [...args.slice(0, testFlag + 1), `--test-concurrency=${budget}`, ...args.slice(testFlag + 1)];
	}
	return args;
}
