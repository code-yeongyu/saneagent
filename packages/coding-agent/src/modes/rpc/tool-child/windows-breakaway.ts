/**
 * Starting a command for the Windows launch shim (senpi#3566, plan todo 4). `startBreakaway`: outside the tool child's
 * Job Object, the only way an explicit `detached: true` launch can outlive the child - `CreateProcessW` with
 * `CREATE_BREAKAWAY_FROM_JOB` (allowed because the job sets `JOB_OBJECT_LIMIT_BREAKAWAY_OK`). `startInJobs`: suspended,
 * assigned to each job, and only then resumed, so a synchronous command is a member before it runs (senpi#4230). The
 * command inherits the caller's standard handles and an explicit environment block with every internal variable
 * removed. Struct layouts are the x64 ones (`STARTUPINFOW` 104 bytes, `PROCESS_INFORMATION` 24 bytes).
 */
import { withoutInternalEnv } from "./launch-env-names.ts";

const CREATE_BREAKAWAY_FROM_JOB = 0x0100_0000;
const CREATE_SUSPENDED = 0x0000_0004;
const CREATE_UNICODE_ENVIRONMENT = 0x0000_0400;
const RESUME_FAILED = 0xffff_ffff;
const STARTF_USESTDHANDLES = 0x0000_0100;
const STARTUPINFOW_BYTES = 104;
const STARTUPINFO_FLAGS_OFFSET = 60;
const STARTUPINFO_STD_INPUT_OFFSET = 80;
const PROCESS_INFORMATION_BYTES = 24;
const PROCESS_ID_OFFSET = 16;
const INFINITE = 0xffff_ffff;
const STD_HANDLES = [-10, -11, -12] as const;

export interface Kernel32Process {
	CreateProcessW(
		commandLine: Uint8Array,
		flags: number,
		environment: Uint8Array,
		startupInfo: Uint8Array,
		processInfo: Uint8Array,
	): number;
	GetStdHandle(which: number): bigint;
	WaitForSingleObject(handle: bigint, ms: number): number;
	GetExitCodeProcess(handle: bigint, exitCode: Uint8Array): number;
	CloseHandle(handle: bigint): number;
	ResumeThread(thread: bigint): number;
	TerminateProcess(process: bigint, exitCode: number): number;
	GetLastError(): number;
}

export class BreakawayError extends Error {
	readonly code = "tool_child_breakaway_failed";
	readonly step: string;
	readonly win32Error: number;
	constructor(step: string, win32Error: number) {
		super(`tool_child_breakaway_failed: ${step} failed (win32 error ${win32Error})`);
		this.name = "BreakawayError";
		this.step = step;
		this.win32Error = win32Error;
	}
}

export function utf16z(text: string): Uint8Array {
	const units = new Uint16Array(text.length + 1);
	for (let index = 0; index < text.length; index++) units[index] = text.charCodeAt(index);
	return new Uint8Array(units.buffer);
}

/** A `CREATE_UNICODE_ENVIRONMENT` block: `NAME=value\0` entries, sorted by name as Windows expects, then one more `\0`. */
function environmentBlock(env: NodeJS.ProcessEnv): Uint8Array {
	const entries = Object.entries(withoutInternalEnv(env))
		.filter((entry): entry is [string, string] => entry[1] !== undefined)
		.sort(([a], [b]) => (a.toUpperCase() < b.toUpperCase() ? -1 : a.toUpperCase() > b.toUpperCase() ? 1 : 0));
	// An empty block is still two NULs: one for the (absent) last entry, one ending the block.
	return utf16z(entries.length === 0 ? "\0" : entries.map(([name, value]) => `${name}=${value}\0`).join(""));
}

export interface BreakawayProcess {
	readonly pid: number;
	/** Blocks until the command exits and returns its exit code. */
	wait(): number;
}

/** A job the command joins before it runs; `exited` (impossible for a suspended command) counts as a refusal. */
export interface CommandJob {
	assign(pid: number): "assigned" | "exited";
}

export function startBreakaway(kernel: Kernel32Process, commandLine: string, env: NodeJS.ProcessEnv): BreakawayProcess {
	const created = createProcess(kernel, commandLine, env, CREATE_BREAKAWAY_FROM_JOB);
	kernel.CloseHandle(created.thread);
	return running(kernel, created);
}

/**
 * Starts the command suspended, assigns it to every job in order (a nested job after its parent), then resumes it. A
 * job that refuses it ends the command before it ran a single instruction, and the refusal propagates.
 */
export function startInJobs(
	kernel: Kernel32Process,
	commandLine: string,
	env: NodeJS.ProcessEnv,
	jobs: readonly CommandJob[],
): BreakawayProcess {
	const created = createProcess(kernel, commandLine, env, CREATE_SUSPENDED);
	try {
		for (const job of jobs)
			if (job.assign(created.pid) !== "assigned")
				throw new Error(`tool_child_job_assign_failed: suspended command ${created.pid} reported exited`);
		if (kernel.ResumeThread(created.thread) === RESUME_FAILED)
			throw new BreakawayError("ResumeThread", kernel.GetLastError());
	} catch (error) {
		kernel.TerminateProcess(created.process, 1);
		kernel.CloseHandle(created.thread);
		kernel.CloseHandle(created.process);
		throw error;
	}
	kernel.CloseHandle(created.thread);
	return running(kernel, created);
}

interface CreatedProcess {
	readonly process: bigint;
	readonly thread: bigint;
	readonly pid: number;
}

function createProcess(
	kernel: Kernel32Process,
	commandLine: string,
	env: NodeJS.ProcessEnv,
	placement: number,
): CreatedProcess {
	const startupInfo = new Uint8Array(STARTUPINFOW_BYTES);
	const view = new DataView(startupInfo.buffer);
	view.setUint32(0, STARTUPINFOW_BYTES, true);
	view.setUint32(STARTUPINFO_FLAGS_OFFSET, STARTF_USESTDHANDLES, true);
	for (const [index, which] of STD_HANDLES.entries())
		view.setBigUint64(STARTUPINFO_STD_INPUT_OFFSET + index * 8, kernel.GetStdHandle(which), true);
	const processInfo = new Uint8Array(PROCESS_INFORMATION_BYTES);
	const flags = placement | CREATE_UNICODE_ENVIRONMENT;
	if (kernel.CreateProcessW(utf16z(commandLine), flags, environmentBlock(env), startupInfo, processInfo) === 0)
		throw new BreakawayError("CreateProcessW", kernel.GetLastError());
	const info = new DataView(processInfo.buffer);
	return {
		process: info.getBigUint64(0, true),
		thread: info.getBigUint64(8, true),
		pid: info.getUint32(PROCESS_ID_OFFSET, true),
	};
}

function running(kernel: Kernel32Process, { process, pid }: CreatedProcess): BreakawayProcess {
	return {
		pid,
		wait: () => {
			kernel.WaitForSingleObject(process, INFINITE);
			const code = new Uint8Array(4);
			const ok = kernel.GetExitCodeProcess(process, code) !== 0;
			kernel.CloseHandle(process);
			if (!ok) throw new BreakawayError("GetExitCodeProcess", kernel.GetLastError());
			return new DataView(code.buffer).getUint32(0, true);
		},
	};
}

interface BunFfi {
	dlopen(
		library: string,
		symbols: Record<string, { args: readonly string[]; returns: string }>,
	): { symbols: Record<string, (...args: unknown[]) => unknown> };
	ptr(value: Uint8Array): unknown;
}

export function loadKernel32Process(): Kernel32Process | undefined {
	if (process.platform !== "win32") return undefined;
	const ffi = process.getBuiltinModule("bun:ffi") as BunFfi | undefined;
	if (ffi === undefined) return undefined;
	const lib = ffi.dlopen("kernel32.dll", {
		CreateProcessW: { args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
		GetStdHandle: { args: ["i32"], returns: "u64" },
		WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
		GetExitCodeProcess: { args: ["u64", "ptr"], returns: "i32" },
		CloseHandle: { args: ["u64"], returns: "i32" },
		ResumeThread: { args: ["u64"], returns: "u32" },
		TerminateProcess: { args: ["u64", "u32"], returns: "i32" },
		GetLastError: { args: [], returns: "u32" },
	});
	const call = (name: string, ...args: unknown[]): unknown => {
		const fn = lib.symbols[name];
		if (fn === undefined) throw new Error(`kernel32 has no ${name}`);
		return fn(...args.map((arg) => (arg instanceof Uint8Array ? ffi.ptr(arg) : arg)));
	};
	return {
		CreateProcessW: (commandLine, flags, environment, startupInfo, processInfo) =>
			Number(
				call(
					"CreateProcessW",
					null,
					commandLine,
					null,
					null,
					1,
					flags,
					environment,
					null,
					startupInfo,
					processInfo,
				),
			),
		GetStdHandle: (which) => BigInt(call("GetStdHandle", which) as number | bigint),
		WaitForSingleObject: (handle, ms) => Number(call("WaitForSingleObject", handle, ms)),
		GetExitCodeProcess: (handle, exitCode) => Number(call("GetExitCodeProcess", handle, exitCode)),
		CloseHandle: (handle) => Number(call("CloseHandle", handle)),
		ResumeThread: (thread) => Number(call("ResumeThread", thread)),
		TerminateProcess: (process, exitCode) => Number(call("TerminateProcess", process, exitCode)),
		GetLastError: () => Number(call("GetLastError")),
	};
}
