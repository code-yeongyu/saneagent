/**
 * The macOS process table read in-process, without a `ps` child (code-yeongyu/oh-my-openagent#16191: a `ps -A` spawned
 * synchronously on the engine's main thread froze the engine when the spawn stalled).
 *
 * - rows: libproc `proc_listallpids`, then `proc_pidinfo(PROC_PIDT_SHORTBSDINFO)` per pid for ppid, pgid, effective uid
 *   and `comm`. XNU answers the short flavor without its same-user check; `PROC_PIDTBSDINFO` keeps that check, so it
 *   would drop root-owned ancestors (`login`, `launchd`) from the protected set.
 * - args: `sysctl(CTL_KERN, KERN_PROCARGS2, pid)`, the buffer `ps` reads; where the kernel refuses it (another user's
 *   process) the row's args are its `comm`.
 *
 * RUNTIME BOUNDARY: `bun:ffi` is fetched with `process.getBuiltinModule("bun:ffi")` (as `utils/process-identity.ts`
 * does), which answers `undefined` on Node; the caller then reads `ps`. Only `node:`-free relative imports, so the
 * codemode worker can still import the judge by path.
 */
import type { ProcessRow } from "./types.ts";

type BunFfi = typeof import("bun:ffi");
type DarwinTable = (deadline: number) => ProcessRow[] | undefined;

/** `struct proc_bsdshortinfo`: its size and the fields a row needs. */
const PROC_PIDT_SHORTBSDINFO = 13;
const SHORTBSDINFO_BYTES = 64;
const PBSI_PID_OFFSET = 0;
const PBSI_PPID_OFFSET = 4;
const PBSI_PGID_OFFSET = 8;
const PBSI_COMM_OFFSET = 16;
const PBSI_COMM_BYTES = 16;
const PBSI_UID_OFFSET = 36;
const CTL_KERN = 1;
const KERN_ARGMAX = 8;
const KERN_PROCARGS2 = 49;
/** macOS's ARG_MAX, used when `kern.argmax` cannot be read. */
const DEFAULT_ARGMAX = 1 << 20;
const FIRST_PID_CAPACITY = 4_096;
const MAX_PID_CAPACITY = 1 << 20;

const decoder = new TextDecoder();
let darwinTable: DarwinTable | null | undefined;

/** Every process's row, or `undefined` when libproc cannot be reached here or the read passes `deadline`. */
export function readDarwinRows(deadline: number): ProcessRow[] | undefined {
	darwinTable ??= loadDarwinTable();
	return darwinTable === null ? undefined : darwinTable(deadline);
}

function cString(bytes: Uint8Array, start: number, end: number): string {
	const stop = bytes.indexOf(0, start);
	return decoder.decode(bytes.subarray(start, stop < 0 || stop > end ? end : stop));
}

/**
 * `KERN_PROCARGS2`: `int argc`, the executable path, NUL padding, then `argc` NUL-terminated words and the
 * environment. The args are the words joined by spaces, as `ps -o args=` prints them; the environment is never read.
 */
export function parseProcArgs(buffer: Uint8Array, length: number): string | undefined {
	const end = Math.min(length, buffer.byteLength);
	if (end < 4) return undefined;
	const argc = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getInt32(0, true);
	let at = buffer.indexOf(0, 4);
	if (at < 0 || at >= end) return undefined;
	while (at < end && buffer[at] === 0) at++;
	const words: string[] = [];
	while (words.length < argc && at < end) {
		const stop = buffer.indexOf(0, at);
		const wordEnd = stop < 0 || stop > end ? end : stop;
		words.push(decoder.decode(buffer.subarray(at, wordEnd)));
		at = wordEnd + 1;
	}
	const text = words.join(" ").trim();
	return text === "" ? undefined : text;
}

function loadDarwinTable(): DarwinTable | null {
	const ffi = process.getBuiltinModule("bun:ffi") as BunFfi | undefined;
	if (ffi === undefined) return null;
	try {
		const { symbols } = ffi.dlopen("libSystem.B.dylib", {
			proc_listallpids: { args: [ffi.FFIType.ptr, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
			proc_pidinfo: {
				args: [ffi.FFIType.i32, ffi.FFIType.i32, ffi.FFIType.u32, ffi.FFIType.ptr, ffi.FFIType.i32],
				returns: ffi.FFIType.i32,
			},
			// `newlen` is a size_t the read never sets; the shim has no u64 and a 32-bit 0 fills the register alike.
			sysctl: {
				args: [
					ffi.FFIType.ptr,
					ffi.FFIType.u32,
					ffi.FFIType.ptr,
					ffi.FFIType.ptr,
					ffi.FFIType.ptr,
					ffi.FFIType.u32,
				],
				returns: ffi.FFIType.i32,
			},
		});
		const length = new BigUint64Array(1);
		const sysctl = (mib: Int32Array, out: Uint8Array): number | undefined => {
			length[0] = BigInt(out.byteLength);
			const result = symbols.sysctl(ffi.ptr(mib), mib.length, ffi.ptr(out), ffi.ptr(length), 0, 0);
			return result === 0 ? Number(length[0]) : undefined;
		};
		const argmaxBytes = new Uint8Array(4);
		const argmax =
			sysctl(new Int32Array([CTL_KERN, KERN_ARGMAX]), argmaxBytes) === 4
				? new DataView(argmaxBytes.buffer).getInt32(0, true)
				: 0;
		const args = new Uint8Array(argmax > 0 ? argmax : DEFAULT_ARGMAX);
		const argsMib = new Int32Array([CTL_KERN, KERN_PROCARGS2, 0]);
		const info = new Uint8Array(SHORTBSDINFO_BYTES);
		const infoView = new DataView(info.buffer);
		const row = (pid: number): ProcessRow | undefined => {
			info.fill(0);
			const filled = symbols.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, ffi.ptr(info), SHORTBSDINFO_BYTES);
			if (filled !== SHORTBSDINFO_BYTES || infoView.getUint32(PBSI_PID_OFFSET, true) !== pid) return undefined;
			const comm = cString(info, PBSI_COMM_OFFSET, PBSI_COMM_OFFSET + PBSI_COMM_BYTES);
			argsMib[2] = pid;
			const argsLength = sysctl(argsMib, args);
			return {
				pid,
				ppid: infoView.getUint32(PBSI_PPID_OFFSET, true),
				pgid: infoView.getUint32(PBSI_PGID_OFFSET, true),
				sid: 0,
				uid: infoView.getUint32(PBSI_UID_OFFSET, true),
				comm,
				args: (argsLength === undefined ? undefined : parseProcArgs(args, argsLength)) ?? comm,
			};
		};
		let pids = new Int32Array(FIRST_PID_CAPACITY);
		const read: DarwinTable = (deadline) => {
			let count = symbols.proc_listallpids(ffi.ptr(pids), pids.byteLength);
			// A full buffer may have cut the list short: grow and list again.
			while (count >= pids.length && pids.length < MAX_PID_CAPACITY) {
				pids = new Int32Array(pids.length * 2);
				count = symbols.proc_listallpids(ffi.ptr(pids), pids.byteLength);
			}
			if (count <= 0 || count >= pids.length) return undefined;
			const rows: ProcessRow[] = [];
			for (const pid of pids.subarray(0, count)) {
				// pid 0 is the kernel task, which `ps -A` does not list either.
				if (pid <= 0) continue;
				if (Date.now() > deadline) return undefined;
				const found = row(pid);
				if (found !== undefined) rows.push(found);
			}
			return rows.length > 0 ? rows : undefined;
		};
		// The offsets are pinned by layout: a build that misreads this process's own parent or uid reads nothing.
		const self = row(process.pid);
		return self !== undefined && self.ppid === process.ppid && self.uid === process.geteuid?.() ? read : null;
	} catch {
		return null;
	}
}
