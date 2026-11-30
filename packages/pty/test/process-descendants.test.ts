import { spawn } from "node:child_process";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativePtyLoadResult } from "../src/native-loader.ts";
import { type ProcessRow, signalSurvivingDescendants, snapshotDescendants } from "../src/process-descendants.ts";
import { TerminalSession, type TerminalSessionExit, type TerminalSessionTreeKillFallback } from "../src/session.ts";

// senpi#7863: the descendant kill must never reach a process that is not a real descendant of the session root.
// Fake pids sit above any real pid_max so they can never collide with this process or its ancestors.
const ROOT = 90_000_000;

function snapshotOf(rows: ReadonlyArray<readonly [number, ProcessRow]>) {
	return snapshotDescendants(ROOT, { readTable: async () => new Map(rows) });
}

describe.skipIf(process.platform === "win32")("descendant snapshot", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps real descendants and excludes pid 1, this process, its ancestors, older and unknown-start rows", async () => {
		const selfParent = ROOT + 50;
		const snapshot = await snapshotOf([
			[ROOT, { ppid: ROOT - 1, start: 500 }],
			[ROOT + 1, { ppid: ROOT, start: 600 }],
			[ROOT + 2, { ppid: ROOT + 1, start: 700 }],
			// A "child" that started before the root is a reused pid; its subtree goes with it.
			[ROOT + 3, { ppid: ROOT, start: 400 }],
			[ROOT + 4, { ppid: ROOT + 3, start: 800 }],
			[ROOT + 5, { ppid: ROOT, start: undefined }],
			[1, { ppid: ROOT, start: 900 }],
			[selfParent, { ppid: ROOT, start: 900 }],
			[process.pid, { ppid: selfParent, start: 950 }],
		]);
		expect([...(snapshot?.pids.keys() ?? [])].sort()).toEqual([ROOT + 1, ROOT + 2]);
	});

	it("is undefined (group kill only) when the table is unreadable, late, or has no start for the root", async () => {
		expect(
			await snapshotDescendants(ROOT, { readTable: () => Promise.reject(new Error("no /proc")) }),
		).toBeUndefined();
		expect(
			await snapshotDescendants(ROOT, { timeoutMs: 10, readTable: () => new Promise(() => {}) }),
		).toBeUndefined();
		expect(await snapshotOf([[ROOT + 1, { ppid: ROOT, start: 600 }]])).toBeUndefined();
	});

	it("a tree kill without a snapshot signals the group and reports the fallback", async () => {
		const fallbacks: TerminalSessionTreeKillFallback[] = [];
		const signals: string[] = [];
		const nativeAvailable: NativePtyLoadResult = {
			native: { PtySession: class NativePtySessionPlaceholder {}, version: () => "0.0.0" },
			diagnostic: null,
		};
		let settle: (exit: TerminalSessionExit) => void = () => {};
		const exited = new Promise<TerminalSessionExit>((resolve) => {
			settle = resolve;
		});
		// A pid no table holds: the snapshot finds no root start and the kill falls back to the group.
		const session = new TerminalSession(
			{ command: "fake-command" },
			{
				nativeLoadResult: nativeAvailable,
				createNativeSession: () => ({
					pid: ROOT,
					write: () => ({ ok: true, note: "fake write" }),
					resize: () => ({ ok: true, note: "fake resize" }),
					kill: (signal = "SIGTERM") => {
						signals.push(signal);
						settle({ backend: "native", exitCode: null, signal, cancelled: true, timedOut: false });
						return { ok: true, note: `fake kill ${signal}` };
					},
					waitExit: () => exited,
				}),
				onTreeKillFallback: (fallback) => fallbacks.push(fallback),
			},
		).start();

		const result = await session.killTree("SIGKILL");
		expect(signals).toEqual(["SIGKILL"]);
		expect(fallbacks).toEqual([{ pid: ROOT, signal: "SIGKILL" }]);
		expect(result.note).toContain("signalled the process group only");
		await session.waitExit();
	});

	it("re-signals an older snapshot's pid only while its start instant still matches", async () => {
		const child = spawn("sh", ["-c", "exec tail -f /dev/null"], { stdio: "ignore" });
		const pid = child.pid;
		if (pid === undefined) throw new Error("child did not start");
		const exited = new Promise((resolve) => child.once("exit", resolve));
		try {
			const start = (await snapshotDescendants(process.pid))?.pids.get(pid);
			if (start === undefined) throw new Error("child missing from the snapshot");
			const kill = vi.spyOn(process, "kill");

			await signalSurvivingDescendants({ pids: new Map([[pid, start + 1]]) }, "SIGKILL");
			expect(kill.mock.calls.filter(([target]) => target === pid)).toEqual([]);

			await signalSurvivingDescendants({ pids: new Map([[pid, start]]) }, "SIGKILL");
			expect(kill.mock.calls.filter(([target]) => target === pid)).toEqual([[pid, "SIGKILL"]]);
			await exited;
		} finally {
			child.kill("SIGKILL");
		}
	});
});
