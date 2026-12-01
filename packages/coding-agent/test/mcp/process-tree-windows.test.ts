import { describe, expect, it } from "vitest";
import { type ProcessTreeDeps, reapProcessTree } from "../../src/core/extensions/builtin/mcp/process-tree.ts";

// D-31 (MCP conformance), platform contract: on Windows a stdio server tree ends with `taskkill /T /F`
// (spec 2026-07-28 basic/transports/stdio: Windows termination); POSIX signals reach only the root there.

function host(platform: NodeJS.Platform, alive: (pid: number) => boolean) {
	const execs: Array<{ file: string; args: readonly string[] }> = [];
	const kills: Array<{ pid: number; signal: string | number | undefined }> = [];
	const deps: ProcessTreeDeps = {
		platform,
		execFile: async (file, args) => {
			execs.push({ file, args });
			return { stdout: "" };
		},
		kill: (pid, signal) => {
			kills.push({ pid, signal });
		},
		isAlive: alive,
	};
	return { deps, execs, kills };
}

describe("process tree reaping on Windows (D-31)", () => {
	it("ends the whole tree with taskkill and sends no POSIX signal", async () => {
		let alive = true;
		const target = host("win32", () => alive);
		target.deps.execFile = async (file, args) => {
			target.execs.push({ file, args });
			alive = false;
			return { stdout: "" };
		};

		await reapProcessTree(99999999, { termWaitMs: 10, killWaitMs: 10 }, target.deps);

		expect(target.execs).toEqual([{ file: "taskkill", args: ["/pid", "99999999", "/T", "/F"] }]);
		expect(target.kills.filter((kill) => typeof kill.signal === "string")).toEqual([]);
	});

	it("does nothing for a root that already exited", async () => {
		const target = host("win32", () => false);

		await reapProcessTree(99999999, { termWaitMs: 10, killWaitMs: 10 }, target.deps);

		expect(target.execs).toEqual([]);
		expect(target.kills).toEqual([]);
	});

	// Without this guard the call is not inert on POSIX: `pgrep -P 1` walks init's whole process tree and
	// signals it. Discovery and signals are injected here, so the case never touches a real process.
	it.each([
		["win32", 1],
		["win32", 0],
		["linux", 1],
		["linux", 0],
		["linux", -5],
	] as const)("on %s never discovers or signals from pid %i", async (platform, pid) => {
		const target = host(platform, () => true);

		await reapProcessTree(pid, { termWaitMs: 10, killWaitMs: 10 }, target.deps);

		expect(target.execs).toEqual([]);
		expect(target.kills).toEqual([]);
	});
});
