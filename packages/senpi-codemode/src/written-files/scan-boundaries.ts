import { spawn } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";

/** What a scan compares between two moments; a rewrite changes at least one of these. */
export interface FileSignature {
	readonly size: number;
	readonly mtimeMs: number;
	readonly ctimeMs: number;
	/** With `ino`, which file this is: differs after a rename-over write even where timestamps are too coarse to. */
	readonly ino: number;
	readonly dev: number;
}

/** Whether two signatures show the same state of one file: no rewrite between them. */
export function sameSignature(left: FileSignature, right: FileSignature): boolean {
	return (
		left.size === right.size &&
		left.mtimeMs === right.mtimeMs &&
		left.ctimeMs === right.ctimeMs &&
		left.ino === right.ino
	);
}

/**
 * What a path names, every symlink followed. `absent` is confirmed absence (nothing there, or a parent is not a
 * directory); `unknown` is any lookup that could not tell, a permission error or a link loop among them.
 */
export type PathIdentity =
	| { readonly kind: "found"; readonly dev: number; readonly ino: number }
	| { readonly kind: "absent" }
	| { readonly kind: "unknown" };

/** The filesystem as the operating system resolves it: symlinks in a path's directories are followed. */
export interface FsAccess {
	/** The path with every symlink in it resolved; undefined when it does not resolve. */
	realpath(path: string): Promise<string | undefined>;
	/** The signature of a regular file, its last entry not followed; undefined for a symlink, anything else and a missing path. */
	lstat(path: string): Promise<FileSignature | undefined>;
	/** The device and inode of whatever the path names, every symlink followed. */
	identity(path: string): Promise<PathIdentity>;
	/**
	 * Opens the path, refusing a symlink as its last entry where the platform can, and reads at most `limit` leading
	 * bytes only when the file it opened is a regular file `accept` takes, asked after the open and before any read;
	 * undefined otherwise.
	 */
	read(
		path: string,
		limit: number,
		accept: (opened: FileSignature) => Promise<boolean>,
	): Promise<Uint8Array | undefined>;
}

export type GitOutcome =
	| { readonly kind: "ok"; readonly stdout: string }
	| { readonly kind: "exit"; readonly code: number }
	/** Killed at the deadline, or its output outgrew the cap. */
	| { readonly kind: "over_budget" }
	| { readonly kind: "unavailable" };

export type RunGit = (
	args: readonly string[],
	options: { readonly cwd: string; readonly timeoutMs: number },
) => Promise<GitOutcome>;

export type ScheduleTimeout = (ms: number, onTimeout: () => void) => () => void;

export const defaultScheduleTimeout: ScheduleTimeout = (ms, onTimeout) => {
	const timer = setTimeout(onTimeout, Math.max(0, ms));
	timer.unref?.();
	return () => clearTimeout(timer);
};

const GIT_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
const GIT_SIGKILL_GRACE_MS = 50;
const GIT_POST_SIGKILL_SETTLE_MS = 30;

export function createNodeFsAccess(): FsAccess {
	return { realpath: realLocation, lstat: statRegularFile, identity: identityOf, read: readLeadingBytes };
}

async function identityOf(path: string): Promise<PathIdentity> {
	try {
		const stats = await stat(path);
		return { kind: "found", dev: stats.dev, ino: stats.ino };
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : undefined;
		return code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : { kind: "unknown" };
	}
}

async function realLocation(path: string): Promise<string | undefined> {
	try {
		return await realpath(path);
	} catch {
		return undefined;
	}
}

async function statRegularFile(path: string): Promise<FileSignature | undefined> {
	try {
		const stats = await lstat(path);
		if (!stats.isFile()) return undefined;
		return signatureOf(stats);
	} catch {
		return undefined;
	}
}

function signatureOf(stats: Stats): FileSignature {
	return { size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, ino: stats.ino, dev: stats.dev };
}

async function readLeadingBytes(
	path: string,
	limit: number,
	accept: (opened: FileSignature) => Promise<boolean>,
): Promise<Uint8Array | undefined> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		// No-follow refuses a symlink as the last entry (Windows has no such flag, `accept` decides there); non-blocking
		// keeps a FIFO swapped in from holding the open, and the file type is checked before a byte is read.
		handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const opened = await handle.stat();
		if (!opened.isFile() || !(await accept(signatureOf(opened)))) return undefined;
		const buffer = new Uint8Array(Math.min(limit, opened.size));
		let filled = 0;
		while (filled < buffer.length) {
			const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
			if (bytesRead === 0) break;
			filled += bytesRead;
		}
		return buffer.subarray(0, filled);
	} catch {
		return undefined;
	} finally {
		await handle?.close();
	}
}

function signalChildTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals, detached: boolean): void {
	const pid = child.pid;
	if (detached && typeof pid === "number" && pid > 0) {
		try {
			process.kill(-pid, signal);
		} catch {
			// Process group already exited.
		}
	}
	try {
		child.kill(signal);
	} catch {
		// Child already exited.
	}
}

export function createGitRunner(
	inheritedEnv: () => Readonly<Record<string, string | undefined>>,
	runnerOptions: { readonly killGraceMs?: number; readonly scheduleTimeout?: ScheduleTimeout } = {},
): RunGit {
	const killGraceMs = runnerOptions.killGraceMs ?? GIT_SIGKILL_GRACE_MS;
	const scheduleTimeout = runnerOptions.scheduleTimeout ?? defaultScheduleTimeout;
	return (args, options) => {
		if (options.timeoutMs <= 0) return Promise.resolve({ kind: "over_budget" });
		return new Promise((resolve) => {
			const {
				GIT_DIR: _gitDir,
				GIT_WORK_TREE: _workTree,
				GIT_INDEX_FILE: _indexFile,
				GIT_PREFIX: _prefix,
				...inherited
			} = inheritedEnv();
			const detached = process.platform !== "win32";
			let settled = false;
			let terminating = false;
			let timedOut = false;
			let outputExceeded = false;
			let totalBytes = 0;
			const chunks: Buffer[] = [];
			let cancelDeadline: (() => void) | undefined;
			let cancelKillGrace: (() => void) | undefined;
			let cancelPostKill: (() => void) | undefined;

			const finish = (outcome: GitOutcome) => {
				if (settled) return;
				settled = true;
				cancelDeadline?.();
				cancelKillGrace?.();
				cancelPostKill?.();
				resolve(outcome);
			};

			const child = spawn("git", [...args], {
				cwd: options.cwd,
				detached,
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
				env: { ...inherited, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
			});

			const terminateAndSettle = () => {
				if (settled || terminating) return;
				terminating = true;
				cancelDeadline?.();
				signalChildTree(child, "SIGTERM", detached);
				cancelKillGrace = scheduleTimeout(killGraceMs, () => {
					if (settled) return;
					signalChildTree(child, "SIGKILL", detached);
					child.stdout?.destroy();
					cancelPostKill = scheduleTimeout(GIT_POST_SIGKILL_SETTLE_MS, () => finish({ kind: "over_budget" }));
				});
			};

			cancelDeadline = scheduleTimeout(options.timeoutMs, () => {
				timedOut = true;
				terminateAndSettle();
			});

			child.stdout?.on("data", (chunk: Buffer) => {
				if (settled || timedOut || outputExceeded) return;
				totalBytes += chunk.length;
				if (totalBytes > GIT_OUTPUT_LIMIT_BYTES) {
					outputExceeded = true;
					terminateAndSettle();
					return;
				}
				chunks.push(chunk);
			});

			child.on("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") finish({ kind: "unavailable" });
				else if (timedOut || outputExceeded) finish({ kind: "over_budget" });
				else finish({ kind: "exit", code: -1 });
			});

			child.on("exit", () => {
				if (timedOut || outputExceeded) finish({ kind: "over_budget" });
			});

			child.on("close", (code) => {
				if (timedOut || outputExceeded) return;
				if (code === 0) finish({ kind: "ok", stdout: Buffer.concat(chunks).toString("utf8") });
				else finish({ kind: "exit", code: code ?? -1 });
			});
		});
	};
}
