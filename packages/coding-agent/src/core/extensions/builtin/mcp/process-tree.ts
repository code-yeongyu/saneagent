import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type McpErrorLogger, safeDelay } from "./wrap.ts";

export interface ProcessTreeDeps {
	readonly platform: NodeJS.Platform;
	execFile(
		file: string,
		args: readonly string[],
		options: { readonly timeout: number; readonly windowsHide?: boolean },
	): Promise<{ stdout: string }>;
	kill(pid: number, signal?: NodeJS.Signals | 0): void;
	isAlive(pid: number): boolean;
}

const execFileAsync = promisify(execFile);
const TASKKILL_TIMEOUT_MS = 5_000;

const defaultDeps: ProcessTreeDeps = {
	platform: process.platform,
	execFile: (file, args, options) => execFileAsync(file, [...args], options),
	kill: (pid, signal) => {
		process.kill(pid, signal);
	},
	isAlive: (pid) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			ignoreExpectedProcessRace(error);
			return false;
		}
	},
};

export async function collectProcessTree(rootPid: number, deps: ProcessTreeDeps = defaultDeps): Promise<number[]> {
	if (!isSignalablePid(rootPid)) return [];
	const seen = new Set<number>();
	const queue = [rootPid];
	for (let index = 0; index < queue.length; index++) {
		const pid = queue[index];
		if (seen.has(pid)) continue;
		seen.add(pid);
		for (const childPid of await childPids(pid, deps)) {
			if (!seen.has(childPid)) queue.push(childPid);
		}
	}
	return [...seen];
}

/**
 * Ends a server's process tree: SIGTERM, then SIGKILL for what survives. `knownPids` carries descendants
 * collected while the root was alive, so ones orphaned by the root's own exit are still reaped. On Windows
 * `taskkill /T /F` walks and ends the tree in one step; there is no softer stage to send.
 */
export async function reapProcessTree(
	rootPid: number,
	options: {
		readonly termWaitMs: number;
		readonly killWaitMs: number;
		readonly knownPids?: Iterable<number>;
		readonly logger?: McpErrorLogger;
	},
	deps: ProcessTreeDeps = defaultDeps,
): Promise<void> {
	// PID 1 and non-positive pids address init or whole process groups; a stdio child is never one of them.
	if (!isSignalablePid(rootPid)) return;
	if (deps.platform === "win32") {
		await reapWindowsTree(rootPid, options, deps);
		return;
	}
	const knownPids = new Set([...(options.knownPids ?? []), ...(await collectProcessTree(rootPid, deps))]);
	if (!someProcessAlive(knownPids, deps)) return;

	killPids(knownPids, "SIGTERM", deps);
	await waitForDead(knownPids, options.termWaitMs, deps);

	for (const pid of await collectProcessTree(rootPid, deps)) knownPids.add(pid);
	if (!someProcessAlive(knownPids, deps)) return;

	killPids(knownPids, "SIGKILL", deps);
	await waitForDead(knownPids, options.killWaitMs, deps);
}

async function reapWindowsTree(
	rootPid: number,
	options: { readonly killWaitMs: number; readonly logger?: McpErrorLogger },
	deps: ProcessTreeDeps,
): Promise<void> {
	if (!deps.isAlive(rootPid)) return;
	try {
		await deps.execFile("taskkill", ["/pid", String(rootPid), "/T", "/F"], {
			timeout: TASKKILL_TIMEOUT_MS,
			windowsHide: true,
		});
	} catch (error) {
		// Exit code 128 means the tree is already gone; any other failure falls back to ending the root.
		if (!isTaskkillNotFound(error)) {
			options.logger?.error("taskkill failed; ending only the MCP server root process", {
				error: error instanceof Error ? error.message : String(error),
			});
			try {
				deps.kill(rootPid);
			} catch (killError) {
				ignoreExpectedProcessRace(killError);
			}
		}
	}
	await waitForDead([rootPid], options.killWaitMs, deps);
}

function isTaskkillNotFound(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === 128;
}

export function delay(ms: number): Promise<void> {
	return safeDelay(ms);
}

async function childPids(parentPid: number, deps: ProcessTreeDeps): Promise<number[]> {
	if (!["darwin", "linux"].includes(deps.platform)) return [];
	try {
		const { stdout } = await deps.execFile("pgrep", ["-P", String(parentPid), "."], { timeout: 1000 });
		return stdout
			.split(/\s+/)
			.map(Number)
			.filter((pid) => isSignalablePid(pid));
	} catch (error) {
		ignoreExpectedProcessRace(error);
		return [];
	}
}

function isSignalablePid(pid: number): boolean {
	return Number.isInteger(pid) && pid > 1;
}

function killPids(pids: Iterable<number>, signal: "SIGTERM" | "SIGKILL", deps: ProcessTreeDeps): void {
	for (const pid of [...pids].reverse()) {
		// Defense in depth: never signal PID 1 (or a non-positive pid), even if a
		// broken or substituted discovery executable returns it. A legitimate MCP
		// child can never be PID 1.
		if (!isSignalablePid(pid)) continue;
		try {
			deps.kill(pid, signal);
		} catch (error) {
			ignoreExpectedProcessRace(error);
		}
	}
}

async function waitForDead(pids: Iterable<number>, timeoutMs: number, deps: ProcessTreeDeps): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!someProcessAlive(pids, deps)) return;
		await delay(25);
	}
}

function someProcessAlive(pids: Iterable<number>, deps: ProcessTreeDeps): boolean {
	for (const pid of pids) {
		if (deps.isAlive(pid)) return true;
	}
	return false;
}

function ignoreExpectedProcessRace(error: unknown): void {
	void error;
}
