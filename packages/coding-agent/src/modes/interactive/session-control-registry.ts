/**
 * Where a terminal's control socket lives and how it appears in the one endpoint registry
 * (`<agentDir>/rpc-host-daemon/<16hex>/`, kind `tui`).
 *
 * Registration runs under the endpoint's ensure lock (the lock `host gc` takes) and writes the
 * generation record BEFORE `endpoint.json`: a reader that can see the endpoint can always see a
 * live generation behind it, so the endpoint is never judged `dead` while it is being registered.
 * The same locked step writes the session record (`tui-session.json`, senpi#2680): after an unclean
 * exit it is the only thing that names the session the terminal held, read by `host status --all`
 * under a pid + processStartTime guard. The directory is named by a socket built from a fresh
 * instance id, so it never holds an earlier generation and the registration skips the
 * dead-generation prune a host's directory needs. A TUI endpoint has nothing to reattach to, so a
 * clean exit removes its whole directory.
 */
import { createHash } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { engineBuildIdentity } from "../../core/engine-build-identity.ts";
import { createDaemonDirectories, createHostDaemonPaths, type HostDaemonPaths } from "../rpc/host-daemon-paths.ts";
import { isNodeErrorCode } from "../rpc/host-ensure-stop.ts";
import { thisProcessStartTime, writeHostRegistration } from "../rpc/host-daemon-registration.ts";
import { acquireHostEnsureLock } from "../rpc/host-ensure-lock.ts";
import { type TuiEndpointSession, writeTuiSessionRecord } from "../rpc/host-tui-session-record.ts";
import { MAX_SOCKET_PATH_BYTES } from "../rpc/socket-ownership.ts";
import { socketSecretPath } from "../rpc/socket-transport.ts";
import { tuiSocketName } from "../rpc/tui-socket.ts";

const PRIVATE_DIRECTORY_MODE = 0o700;
const REGISTRY_LOCK_WAIT_MS = 5_000;

/**
 * `<agentDir>/rpc/tui/t-<16hex>.sock`, or - when the agent directory is too deep for `sun_path` -
 * the same name directly in `<tmpdir>/senpi-rpc-<sha256(agentDir)[:8]>/`, or in `/tmp/senpi-rpc-<8hex>/` when
 * even that is too long. The directory holds only TUI sockets and their secrets, so it has no `tui/` level: every
 * byte it saves keeps the socket inside an owned temp root a little longer (senpi#3758). The fallback root is
 * predictable, so it is used only when it is a real directory owned by this user with no group or
 * other access; anything else fails the registration instead of binding into it. The trust decision never follows a
 * symlink: the final component is opened with O_NOFOLLOW and judged by fstat on that descriptor, and its mode is never
 * changed through the path, so a name another local user planted in a shared temp directory is refused. On win32 the path is only the
 * logical address (the listener binds a named pipe hashed from it), so it never moves (senpi#4267).
 */
export async function resolveTuiSocket(agentDir: string, instanceId: string): Promise<string> {
	const name = tuiSocketName(instanceId);
	const primary = join(agentDir, "rpc", "tui", name);
	if (process.platform === "win32" || Buffer.byteLength(primary) <= MAX_SOCKET_PATH_BYTES) {
		await makePrivateDirectory(dirname(primary));
		return primary;
	}
	const fallbackName = `senpi-rpc-${createHash("sha256").update(agentDir).digest("hex").slice(0, 8)}`;
	const scopedRoot = join(tmpdir(), fallbackName);
	// Test launchers supply a short owned TMPDIR. A normal user's long macOS temp path
	// still needs the original short system fallback to fit sun_path.
	const root =
		Buffer.byteLength(join(scopedRoot, name)) <= MAX_SOCKET_PATH_BYTES ? scopedRoot : join("/tmp", fallbackName);
	await ensureOwnedFallbackRoot(root);
	const fallback = join(root, name);
	if (Buffer.byteLength(fallback) > MAX_SOCKET_PATH_BYTES) {
		throw new Error(`socket path ${fallback} exceeds ${MAX_SOCKET_PATH_BYTES} bytes`);
	}
	return fallback;
}

async function makePrivateDirectory(directory: string): Promise<void> {
	await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
	await chmod(directory, PRIVATE_DIRECTORY_MODE);
}

async function ensureOwnedFallbackRoot(directory: string): Promise<void> {
	const unsafe = new Error(`alt_root_unsafe: ${directory} is not a private directory of this user`);
	try {
		await mkdir(directory, { mode: PRIVATE_DIRECTORY_MODE });
	} catch (error) {
		if (!isNodeErrorCode(error, "EEXIST")) throw error;
	}
	const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(
		(error: unknown) => {
			// ELOOP: the final component is a symlink (EMLINK on FreeBSD); ENOTDIR: it is not a directory.
			if (["ELOOP", "EMLINK", "ENOTDIR"].some((code) => isNodeErrorCode(error, code))) throw unsafe;
			throw error;
		},
	);
	try {
		const stat = await handle.stat();
		if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw unsafe;
	} finally {
		await handle.close();
	}
}

export interface TuiRegistryEntry {
	readonly paths: HostDaemonPaths;
	readonly socket: string;
}

export async function registerTuiEndpoint(options: {
	readonly agentDir: string;
	readonly socket: string;
	readonly instanceId: string;
	/** The session the terminal holds, recorded for readers after an unclean exit (senpi#2680). */
	readonly session?: TuiEndpointSession;
}): Promise<TuiRegistryEntry> {
	const paths = createHostDaemonPaths({ socket: options.socket, agentDir: options.agentDir });
	const release = await acquireHostEnsureLock(options.socket, REGISTRY_LOCK_WAIT_MS);
	try {
		await writeHostRegistration(
			paths,
			{
				record: { pid: process.pid, processStartTime: await thisProcessStartTime() },
				socket: options.socket,
				instanceId: options.instanceId,
				generation: 0,
				launchProfileId: "tui",
				build: engineBuildIdentity(),
			},
			{ fresh: true },
		);
		await createDaemonDirectories(paths, { kind: "tui" });
		if (options.session !== undefined) {
			await writeTuiSessionRecord(paths, options.session, {
				pid: process.pid,
				processStartTime: await thisProcessStartTime(),
			});
		}
	} finally {
		await release();
	}
	return { paths, socket: options.socket };
}

export async function unregisterTuiEndpoint(entry: TuiRegistryEntry): Promise<void> {
	const release = await acquireHostEnsureLock(entry.socket, REGISTRY_LOCK_WAIT_MS).catch(() => undefined);
	try {
		await rm(entry.socket, { force: true });
		await rm(socketSecretPath(entry.socket), { force: true });
		await rm(entry.paths.dir, { recursive: true, force: true });
	} finally {
		await release?.();
	}
}

export function unregisterTuiEndpointSync(entry: TuiRegistryEntry): void {
	rmSync(entry.socket, { force: true });
	rmSync(socketSecretPath(entry.socket), { force: true });
	rmSync(entry.paths.dir, { recursive: true, force: true });
}
