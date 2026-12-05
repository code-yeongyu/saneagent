#!/usr/bin/env node
/**
 * Runs one step of the release's forced test suite as the leader of its own process group and, when the budget
 * runs out, kills the whole step tree and exits, so a hung step cannot hold the release past its budget (senpi#2291).
 * The tree is more than the step's group: run-workspaces (package-manager.mjs) and run-tests.mjs spawn npm and
 * vitest detached, in groups of their own, so the kill follows every descendant into its group (senpi#6141). It
 * stops each group it finds before walking further, so nothing in the tree can start a process (or exit and orphan
 * its children) between the walk and the SIGKILL, then waits until those processes are gone before exiting.
 * `release-forced-test-suite.mjs` `runForcedTestSuite` runs one per step (the coding-agent shards at once) and maps
 * exit 124 to the timeout error naming that step.
 *
 * Usage: node release-forced-test-supervisor.mjs <timeoutMs> <bin> [args...]
 */
import { execFileSync, spawn } from "node:child_process";

const SUPERVISOR_TIMEOUT_EXIT = 124;
/** How long the supervisor waits for the processes it killed to be gone before it exits anyway. */
const KILL_SETTLE_MS = 5_000;
const KILL_SETTLE_POLL_MS = 25;

const [timeoutArg, bin, ...args] = process.argv.slice(2);
const timeoutMs = Number(timeoutArg);
if (!bin || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
	process.stderr.write("usage: release-forced-test-supervisor.mjs <timeoutMs> <bin> [args...]\n");
	process.exit(2);
}

/** Every process `ps` lists; empty where there is no `ps` (Windows), which leaves only the step's group to kill. */
function processTable() {
	let listing;
	try {
		listing = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], { encoding: "utf8" });
	} catch {
		return [];
	}
	return listing.split("\n").flatMap((line) => {
		const [pid, ppid, pgid, stat = ""] = line.trim().split(/\s+/);
		return pid ? [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), zombie: stat.startsWith("Z") }] : [];
	});
}

/** The descendants of `rootPid`, whatever process group each one leads or joined. */
function descendants(rootPid) {
	const table = processTable();
	const found = new Map();
	for (let parents = new Set([rootPid]); parents.size > 0; ) {
		const children = table.filter((row) => parents.has(row.ppid) && !found.has(row.pid));
		for (const row of children) found.set(row.pid, row);
		parents = new Set(children.map((row) => row.pid));
	}
	return [...found.values()];
}

function signal(target, name) {
	try {
		process.kill(target, name);
	} catch {
		// Already gone, or not a process group on this platform.
	}
}

const child = spawn(bin, args, { stdio: "inherit", detached: true });

function killStepTree() {
	const groups = new Set([child.pid]);
	const pids = new Set([child.pid]);
	signal(-child.pid, "SIGSTOP");
	for (let fresh = descendants(child.pid); fresh.length > 0; ) {
		for (const row of fresh) {
			pids.add(row.pid);
			if (!groups.has(row.pgid)) {
				groups.add(row.pgid);
				signal(-row.pgid, "SIGSTOP");
			}
		}
		fresh = descendants(child.pid).filter((row) => !pids.has(row.pid));
	}
	for (const group of groups) signal(-group, "SIGKILL");
	const deadline = Date.now() + KILL_SETTLE_MS;
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	while (Date.now() < deadline && processTable().some((row) => pids.has(row.pid) && !row.zombie)) {
		Atomics.wait(sleeper, 0, 0, KILL_SETTLE_POLL_MS);
	}
}

const timer = setTimeout(() => {
	killStepTree();
	process.exit(SUPERVISOR_TIMEOUT_EXIT);
}, timeoutMs);
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(name, () => {
		killStepTree();
		process.exit(1);
	});
}
child.on("error", (err) => {
	clearTimeout(timer);
	process.stderr.write(`${bin} could not start: ${err.message}\n`);
	process.exit(1);
});
child.on("exit", (code, exitSignal) => {
	clearTimeout(timer);
	killStepTree();
	process.exit(code ?? (exitSignal ? 1 : 0));
});
