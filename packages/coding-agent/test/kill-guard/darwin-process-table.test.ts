// code-yeongyu/oh-my-openagent#16191: on macOS the kill guard read its process table with a synchronous `ps -A` on the
// engine's main thread, and a stalled spawn froze the engine. Under Bun it now reads libproc and KERN_PROCARGS2
// in-process; `ps` is only the fallback where `bun:ffi` is missing or its read fails its self-check.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KillGuardSpawnSync } from "../../src/core/kill-guard/process-view.ts";
import type { ProcessRow } from "../../src/core/kill-guard/types.ts";

beforeEach(() => vi.resetModules());
afterEach(() => vi.restoreAllMocks());

const encoder = new TextEncoder();

/** A KERN_PROCARGS2 buffer: argc, the executable path, NUL padding, the argv words, then the environment. */
function procArgs(argc: number, exec: string, words: readonly string[], env: readonly string[] = []): Uint8Array {
	const parts = [exec, "\0\0\0", ...[...words, ...env].map((word) => `${word}\0`)].join("");
	const body = encoder.encode(parts);
	const buffer = new Uint8Array(4 + body.byteLength);
	new DataView(buffer.buffer).setInt32(0, argc, true);
	buffer.set(body, 4);
	return buffer;
}

interface FakeProcess {
	readonly pid: number;
	readonly ppid: number;
	readonly pgid: number;
	readonly uid: number;
	readonly comm: string;
	/** `undefined` when the kernel refuses KERN_PROCARGS2 (another user's process). */
	readonly args?: Uint8Array;
}

const uid = process.geteuid?.() ?? 501;
const self = (ppid = process.ppid): FakeProcess => ({
	pid: process.pid,
	ppid,
	pgid: process.pid,
	uid,
	comm: "bun",
	args: procArgs(2, "/usr/local/bin/bun", ["bun", "senpi"], ["HOME=/Users/me"]),
});
const LAUNCHD: FakeProcess = { pid: 1, ppid: 0, pgid: 1, uid: 0, comm: "launchd" };
const SLEEPER: FakeProcess = {
	pid: 4242,
	ppid: process.pid,
	pgid: 4242,
	uid,
	comm: "sleep",
	args: procArgs(2, "/bin/sleep", ["sleep", "30"], ["TERM=xterm"]),
};

/** `bun:ffi` over a fake libSystem that answers libproc and sysctl from `table`. */
function fakeFfi(table: readonly FakeProcess[]) {
	const views = new Map<number, ArrayBufferView>();
	let next = 1;
	const bytes = (pointer: number) => {
		const view = views.get(pointer);
		if (view === undefined) throw new Error(`unknown pointer ${pointer}`);
		return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
	};
	const symbols = {
		proc_listallpids: (pointer: number, size: number) => {
			const pids = new DataView(bytes(pointer).buffer, bytes(pointer).byteOffset, size);
			const listed = [0, ...table.map((entry) => entry.pid)];
			listed.forEach((pid, index) => pids.setInt32(index * 4, pid, true));
			return listed.length;
		},
		proc_pidinfo: (pid: number, _flavor: number, _arg: number, pointer: number, size: number) => {
			const entry = table.find((candidate) => candidate.pid === pid);
			if (entry === undefined) return 0;
			const out = bytes(pointer);
			const view = new DataView(out.buffer, out.byteOffset, size);
			view.setUint32(0, entry.pid, true);
			view.setUint32(4, entry.ppid, true);
			view.setUint32(8, entry.pgid, true);
			out.set(encoder.encode(entry.comm), 16);
			view.setUint32(36, entry.uid, true);
			return size;
		},
		sysctl: (mibPointer: number, count: number, outPointer: number, lengthPointer: number) => {
			const mib = new Int32Array(bytes(mibPointer).buffer, bytes(mibPointer).byteOffset, count);
			const out = bytes(outPointer);
			const length = new DataView(bytes(lengthPointer).buffer, bytes(lengthPointer).byteOffset, 8);
			if (mib[1] === 8) {
				new DataView(out.buffer, out.byteOffset, 4).setInt32(0, 4096, true);
				length.setBigUint64(0, 4n, true);
				return 0;
			}
			const args = table.find((entry) => entry.pid === mib[2])?.args;
			if (args === undefined) return -1;
			out.set(args);
			length.setBigUint64(0, BigInt(args.byteLength), true);
			return 0;
		},
	};
	return {
		FFIType: { i32: 5, u32: 6, ptr: 12 },
		ptr: (view: ArrayBufferView) => {
			views.set(next, view);
			return next++;
		},
		dlopen: () => ({ symbols }),
	};
}

function withFfi(ffi: ReturnType<typeof fakeFfi> | undefined) {
	const original = process.getBuiltinModule;
	vi.spyOn(process, "getBuiltinModule").mockImplementation((name: string) =>
		name === "bun:ffi" ? ffi : original(name),
	);
}

const PS_OUTPUT = `    1     0     1     0     0 /sbin/launchd /sbin/launchd\n${process.pid} ${process.ppid} ${process.pid} 0 ${uid} bun bun senpi\n`;

function recordingSpawn() {
	const calls: string[] = [];
	const spawnSync: KillGuardSpawnSync = (file) => {
		calls.push(file);
		return { status: 0, stdout: PS_OUTPUT };
	};
	return { calls, spawnSync };
}

describe("parseProcArgs", () => {
	it.each<[string, Uint8Array, number, string | undefined]>([
		["an empty buffer", new Uint8Array(0), 0, undefined],
		["a buffer shorter than argc", new Uint8Array([1, 0]), 2, undefined],
		["argc 0 with only the executable path", procArgs(0, "/bin/zsh", [], ["PATH=/bin"]), Infinity, undefined],
		["one word", procArgs(1, "/bin/zsh", ["-zsh"]), Infinity, "-zsh"],
		[
			"many words, never the environment",
			procArgs(3, "/usr/bin/python3", ["python3", "-m", "http.server"], ["SECRET=x", "HOME=/h"]),
			Infinity,
			"python3 -m http.server",
		],
		["a length that cuts the last word", procArgs(2, "/bin/sleep", ["sleep", "30"]), 4 + 20, "sleep 3"],
	])("%s", async (_name, buffer, length, expected) => {
		const { parseProcArgs } = await import("../../src/core/kill-guard/darwin-process-table.ts");
		expect(parseProcArgs(buffer, Number.isFinite(length) ? length : buffer.byteLength)).toBe(expected);
	});
});

describe("the darwin process view", () => {
	it("reads every row through libproc and starts no ps", async () => {
		withFfi(fakeFfi([LAUNCHD, self(), SLEEPER]));
		const { createProcessView } = await import("../../src/core/kill-guard/process-view.ts");
		const spawn = recordingSpawn();
		const rows = createProcessView("darwin", spawn.spawnSync)?.rows;
		expect(spawn.calls).toEqual([]);
		expect(rows).toEqual<ProcessRow[]>([
			{ pid: 1, ppid: 0, pgid: 1, sid: 0, uid: 0, comm: "launchd", args: "launchd" },
			{ pid: process.pid, ppid: process.ppid, pgid: process.pid, sid: 0, uid, comm: "bun", args: "bun senpi" },
			{ pid: 4242, ppid: process.pid, pgid: 4242, sid: 0, uid, comm: "sleep", args: "sleep 30" },
		]);
	});

	it.each([
		["bun:ffi is missing (Node)", undefined],
		["the layout self-check misreads this process", fakeFfi([LAUNCHD, self(process.ppid + 1)])],
	])("falls back to one ps read when %s", async (_name, ffi) => {
		withFfi(ffi);
		const { createProcessView } = await import("../../src/core/kill-guard/process-view.ts");
		const spawn = recordingSpawn();
		const rows = createProcessView("darwin", spawn.spawnSync)?.rows;
		expect(spawn.calls).toEqual(["ps"]);
		expect(rows?.map((row) => row.pid)).toEqual([1, process.pid]);
	});
});
