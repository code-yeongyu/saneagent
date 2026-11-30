/**
 * The ensure lock of one endpoint: the one lock every operation that changes WHO serves a socket takes
 * first - `ensureHost` (start, reuse, upgrade), `handoffHost` (a forced handoff) and `host gc` (removal) -
 * so none of them ever acts on a state another one is halfway through changing.
 *
 * It is keyed by the socket's transport address rather than by any agent directory, so two
 * installations targeting one endpoint exclude each other, and on POSIX by the canonical spelling of
 * that address, so two spellings of one socket exclude each other too.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalEndpointPath } from "./host-daemon-paths.ts";
import { acquireOwnershipSafeLock } from "./ownership-safe-lock.ts";
import { resolveSocketTransportAddress } from "./socket-transport.ts";

/** Each SQLite busy wait stays short: it blocks the event loop, so a same-process holder could never finish. */
const LOCK_BUSY_WAIT_MS = 100;

/**
 * The directory every endpoint lock lives in: one per OS user. A single shared directory in the shared temp dir was
 * created by whichever user started an engine first, and every other user of the computer could then not start one.
 */
function hostLockDirectory(uid: number | undefined): string {
	return join(tmpdir(), `senpi-rpc-host-locks-${uid ?? 0}`);
}

/** The endpoint lock every ensure of `socket` serializes on, without its `.lock` suffix. */
export function hostEnsureLockTarget(socket: string, uid: number | undefined = process.getuid?.()): string {
	// senpi#6738: the OS temp directory is shared by every user of the machine, and the first user's root
	// directory is not writable by a second one, so the same socket's ensure lock deadlocked across users
	// (EACCES). The root is per user; the socket name inside it is unchanged, so existing single-user
	// installs keep their lock files' names.
	return join(hostLockDirectory(uid), createSocketLockName(socket));
}

class HostLockDirUnsafeError extends Error {
	readonly code = "host_lock_dir_unsafe";
	constructor(directory: string) {
		super(`host_lock_dir_unsafe: ${directory} is not a private directory of this user`);
	}
}

/**
 * Creates the lock directory 0700, or proves an existing one is a real directory of this user: opened without following
 * a symlink and checked through that handle, so nothing planted at the predictable name is ever used or changed.
 * Anything else is refused with `host_lock_dir_unsafe` instead of an unexplained start failure.
 */
export async function prepareHostLockDirectory(): Promise<void> {
	const directory = hostLockDirectory(process.getuid?.());
	if (process.platform === "win32") {
		await mkdir(directory, { recursive: true });
		return;
	}
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => {
		throw new HostLockDirUnsafeError(directory);
	});
	try {
		const stat = await handle.stat();
		if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new HostLockDirUnsafeError(directory);
		if ((stat.mode & 0o077) !== 0) await handle.chmod(0o700);
	} finally {
		await handle.close();
	}
}

export async function acquireHostEnsureLock(socket: string, waitMs: number): Promise<() => Promise<void>> {
	const lockTarget = hostEnsureLockTarget(socket);
	await prepareHostLockDirectory();
	await writeFile(lockTarget, "", { flag: "a", mode: 0o600 });
	return acquireOwnershipSafeLock(`${lockTarget}.lock`, hostEnsureLockOptions(waitMs));
}

export function hostEnsureLockOptions(waitMs: number) {
	return {
		retries: { retries: Math.ceil(waitMs / LOCK_BUSY_WAIT_MS), minTimeout: 20, maxTimeout: LOCK_BUSY_WAIT_MS },
	} as const;
}

function createSocketLockName(socket: string): string {
	return createHash("sha256").update(socketLockAddress(socket), "utf8").digest("hex").slice(0, 32);
}

/**
 * One address per PHYSICAL socket: the canonical endpoint path (`/tmp` vs `/private/tmp`, a symlinked
 * agent directory), the identity the daemon directory is named by, so a gc holding one spelling's lock
 * can never unlink the socket an ensure through the other spelling just bound. Named pipes and abstract
 * sockets have no directory to resolve.
 */
function socketLockAddress(socket: string): string {
	if (process.platform === "win32" || socket.startsWith("\0")) {
		return resolveSocketTransportAddress(socket, process.platform);
	}
	return canonicalEndpointPath(socket);
}
