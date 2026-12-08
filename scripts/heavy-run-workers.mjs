// Per-run test-worker budget from the fleet's heavy-run wrapper.
//
// A shared build host runs several heavy jobs at once, one per slot, and its
// wrapper exports HEAVY_RUN_WORKERS: the number of test workers this one job may
// keep busy. Left alone, a whole-suite run starts every runner at its default
// pool size (about one worker per core), once per concurrent workspace lane, and
// one job alone oversubscribes the host. When the variable holds a positive
// integer, run-workspaces.mjs divides it between the lanes it runs at once
// (passing each child its share under the same name), and run-tests.mjs turns the
// share it receives into the runner's own worker cap. Unset or not a positive
// integer, nothing changes: CI and developer machines keep the runners' defaults.
//
// The budget only ever lowers a runner's worker count. Vitest's `--maxWorkers`
// flag (and `VITEST_MAX_WORKERS`) replaces the config's own bound, so a budget
// passed that way raised the CI fork bound of 2 that the subprocess-heavy suites
// declare to the budget (8 on an 8-vCPU sandbox). Vitest configs therefore apply
// the budget themselves through `vitestMaxWorkers`.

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
 * The `maxWorkers` a Vitest config declares: its own `bound` (undefined is Vitest's
 * default) lowered to the budget, never raised above it.
 * @param {number | undefined} [bound]
 * @returns {number | undefined}
 */
export function vitestMaxWorkers(bound, env = process.env) {
	const budget = workerBudget(env);
	if (budget === undefined) return bound;
	return bound === undefined ? budget : Math.min(bound, budget);
}

/**
 * The runner arguments with the runner's own worker cap applied. `node --test`
 * takes `--test-concurrency` before its file list. Vitest gets no inserted flag,
 * because a flag would replace the config's own bound (its config applies the
 * budget through `vitestMaxWorkers`); a `--maxWorkers` the caller already passed
 * is lowered to the budget, never duplicated (Vitest refuses a repeated
 * `--maxWorkers`). Every other runner here (`bun test` without `--parallel`) runs
 * its files in one process already and is left unchanged.
 */
export function cappedRunnerArguments(runner, args, budget) {
	if (budget === undefined) return args;
	if (runner === "vitest") return lowerExisting(args, "--maxWorkers", budget);
	const testFlag = args.indexOf("--test");
	if (basename(runner, ".exe") === "node" && testFlag >= 0) {
		return withCap(args, "--test-concurrency", budget, testFlag + 1);
	}
	return args;
}

/** Lowers an existing `<flag>=N` / `<flag> N` to the budget; without one the arguments are unchanged. */
function lowerExisting(args, flag, budget) {
	return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`))
		? withCap(args, flag, budget, args.length)
		: args;
}

/** Lowers an existing `<flag>=N` / `<flag> N` to the budget, or inserts `<flag>=budget` at `at`. */
function withCap(args, flag, budget, at) {
	const index = args.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
	if (index < 0) return [...args.slice(0, at), `${flag}=${budget}`, ...args.slice(at)];
	const inline = args[index] !== flag;
	const value = Number(inline ? args[index].slice(flag.length + 1) : args[index + 1]);
	const capped = `${flag}=${Number.isInteger(value) && value > 0 ? Math.min(value, budget) : budget}`;
	return [...args.slice(0, index), capped, ...args.slice(index + (inline ? 1 : 2))];
}
