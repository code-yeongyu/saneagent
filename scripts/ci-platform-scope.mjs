#!/usr/bin/env node

// Decides whether a CI run needs the full macOS/Windows job set (senpi#3957, senpi#6834), and verifies the
// `Check and test` fan-in against that decision.
//
// Hosted macOS and Windows runners have little concurrency, and release runs queue behind pull requests for them, so
// a pull request runs Linux only; nothing in its diff or labels turns the platform set on. Every other event (the push
// to main after the merge, a manual dispatch, a release calling the workflow) always runs the full set, and
// auto-revert.yml reverts the culprit merge when that main run is red (senpi#7969).

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Jobs that run only on a macOS or Windows runner. Each is skipped when the run is not full, so the
// fan-in accepts `skipped` for exactly these jobs and only then.
export const PLATFORM_JOBS = [
	"macos-combined",
	"windows-combined",
	"windows-combined-build",
	"socket-secret-native-windows",
	"python-kernel-windows",
];

// Heavy Linux jobs a pull request skips (ci.yml platform-scope `heavy`, senpi#7904): the whole suite is the lane's own run
// before merge plus the main push run after it. test-coding-agent and test-workspaces skip with their build.
export const HEAVY_JOBS = ["codemode-tests", "test-coding-agent", "fused-equivalence", "test-workspaces"];

const PULL_REQUEST_EVENTS = new Set(["pull_request", "pull_request_target", "merge_group"]);

/**
 * @param {{ event: string }} input
 * @returns {{ full: boolean, reason: string }}
 */
export function classify({ event }) {
	if (!PULL_REQUEST_EVENTS.has(event)) return { full: true, reason: `event ${event} always runs the full set` };
	return { full: false, reason: `${event} runs Linux only` };
}

/**
 * @param {Record<string, { result: string }>} needs  the fan-in job's `needs` context
 * @param {string} full  platform-scope's `full` output; anything but "false" counts as a full run
 * @param {string} [heavy]  platform-scope's `heavy` output; anything but "false" requires the heavy Linux jobs
 * @param {string} [eqCases]  prompt-eq-scope's `cases` output (ci-prompt-eq-scope.mjs); any selected case requires the
 *   fused-equivalence run on a light run too (senpi#8311)
 * @returns {string[]} one error per job that blocks the gate
 */
export function verifyNeeds(needs, full, heavy = "true", eqCases = "") {
	const skippable = new Set([...(full === "false" ? PLATFORM_JOBS : []), ...(heavy === "false" ? HEAVY_JOBS : [])]);
	if (eqCases !== "") skippable.delete("fused-equivalence");
	return Object.entries(needs)
		.filter(([name, { result }]) => result !== "success" && !(result === "skipped" && skippable.has(name)))
		.map(([name, { result }]) => `${name} finished with result '${result}'`);
}

function argument(argv, name) {
	const index = argv.indexOf(`--${name}`);
	if (index === -1 || index + 1 >= argv.length) throw new Error(`missing --${name}`);
	return argv[index + 1];
}

function main(argv) {
	const [command, ...rest] = argv;
	if (command === "classify") {
		const decision = classify({ event: argument(rest, "event") });
		console.log(`full=${decision.full} (${decision.reason})`);
		if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `full=${decision.full}\n`);
		return 0;
	}
	if (command === "verify") {
		const needs = JSON.parse(process.env.NEEDS_JSON ?? "");
		const full = argument(rest, "full");
		const heavy = rest.includes("--heavy") ? argument(rest, "heavy") : "true";
		const eqCases = rest.includes("--eq-cases") ? argument(rest, "eq-cases") : "";
		for (const [name, { result }] of Object.entries(needs)) console.log(`${name}: ${result}`);
		const errors = verifyNeeds(needs, full, heavy, eqCases);
		for (const error of errors) console.log(`::error::a required CI job ${error}`);
		return errors.length === 0 ? 0 : 1;
	}
	throw new Error(`unknown command: ${command}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	process.exitCode = main(process.argv.slice(2));
}
