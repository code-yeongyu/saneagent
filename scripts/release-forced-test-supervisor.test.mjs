#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SUPERVISOR = fileURLToPath(new URL("./release-forced-test-supervisor.mjs", import.meta.url));
const HANG = "setInterval(() => {}, 1000)";
/** A budget no case reaches: each case ends the step through the supervisor's stop path, the kill its timeout uses. */
const UNREACHED_BUDGET_MS = 600_000;

/**
 * A step whose worker sits `groups` detached process groups below the step. Every process of the tree prints its pid
 * when it runs, the worker as `worker <pid>`.
 */
function stepSource(groups) {
	const worker = `process.stdout.write("worker " + process.pid + "\\n"); ${HANG};`;
	const spawning = (child, detached) =>
		`process.stdout.write(process.pid + "\\n"); require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "inherit", detached: ${detached} }); ${HANG};`;
	let source = spawning(worker, groups > 0);
	for (let level = 1; level < groups; level++) source = spawning(source, true);
	return source;
}

/** Whether `pid` still runs; a zombie waiting for its new parent to reap it has already ended. */
function running(pid) {
	try {
		const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
		return state !== "" && !state.startsWith("Z");
	} catch (err) {
		// A missing `ps` is a broken test environment, not a dead process; never pass vacuously on it.
		if (err?.code === "ENOENT") throw err;
		return false;
	}
}

// senpi#6141: run-workspaces starts npm and run-tests starts vitest detached, each leading a process group of its own,
// so the worker that hangs sits two groups below the step's. Killing only the step's group left it running.
describe("release-forced-test-supervisor kill (senpi#6141)", { skip: process.platform === "win32" }, () => {
	for (const { where, groups } of [
		{ where: "in the step's own process group", groups: 0 },
		{ where: "two detached process groups down", groups: 2 },
	]) {
		it(`leaves no step process running once it exits, with the worker ${where}`, async () => {
			const supervisor = spawn(
				process.execPath,
				[SUPERVISOR, String(UNREACHED_BUDGET_MS), process.execPath, "-e", stepSource(groups)],
				{ stdio: ["ignore", "pipe", "inherit"] },
			);
			const exited = once(supervisor, "exit");
			const tree = [];
			for await (const line of createInterface({ input: supervisor.stdout })) {
				tree.push(Number(line.replace("worker ", "")));
				if (line.startsWith("worker ")) break;
			}
			assert.equal(tree.length, groups === 0 ? 2 : groups + 1, "every process of the step tree reported");

			supervisor.kill("SIGTERM");
			await exited;
			// Survivors of a failing run still hold the pipe; never let them keep this test alive.
			supervisor.stdout.destroy();

			const survivors = tree.filter(running);
			for (const pid of survivors) process.kill(pid, "SIGKILL");
			assert.deepEqual(survivors, [], "a step process was left running after the supervisor exited");
		});
	}
});
