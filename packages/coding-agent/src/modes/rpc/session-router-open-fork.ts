/**
 * `open_session { forkFrom }` (omo#13031): the open forks a session this engine can read and answers like any open.
 * `forkFrom` names the source by its durable id, looked up in this host's own session folder as `find_session` does,
 * or by an absolute session file path. The fork is a new file in this host's session folder for the open's folder,
 * written by `SessionManager.forkFrom` (a new id, the source's entries up to now, `parentSession` naming the source),
 * and the open then opens that file. The source's file is only read.
 *
 * A source this engine cannot read is refused, typed, and nothing is opened: an id no session file of this host
 * carries is `fork_source_not_local` (it may live on another device or agent dir), and so is a path outside this
 * host's own session folder (symlinks resolved), so a fork never reads another agent dir's or another account's
 * transcript; a path with no readable session file, or an id two files carry, is `fork_source_not_found`. A fork
 * never falls back to a plain new session.
 */
import { realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { readHeaderCwd } from "../../core/session-header-cwd.ts";
import { getDefaultSessionDir, SessionManager } from "../../core/session-manager.ts";
import { findSessionFile } from "./find-session.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import { RPC_ERROR_INVALID_LAUNCH_PROFILE } from "./rpc-types.ts";
import type { RouterContext } from "./session-router-context.ts";
import { error } from "./session-router-errors.ts";

const FORK_SOURCE_NOT_FOUND = "fork_source_not_found";
const FORK_SOURCE_NOT_LOCAL = "fork_source_not_local";

type OpenSessionCommand = Extract<RpcCommand, { type: "open_session" }>;

/** The open a fork becomes: the same command, now naming the fork's file and folder. `discard` removes that file. */
export interface ForkedOpen {
	readonly command: OpenSessionCommand;
	discard(): Promise<void>;
}

/** The source a fork reads: its real path inside this host's session folder, and the file it was when checked. */
interface ForkSource {
	readonly path: string;
	readonly cwd: string | undefined;
	readonly identity: FileIdentity;
}

interface FileIdentity {
	readonly dev: number;
	readonly ino: number;
}

type Refusal = { readonly refused: string; readonly detail?: string };

const OUTSIDE_FOLDER: Refusal = {
	refused: FORK_SOURCE_NOT_LOCAL,
	detail: "the session file is outside this host's session folder",
};

async function forkSource(
	host: RouterContext,
	forkFrom: string,
	agentDir: string | undefined,
): Promise<ForkSource | Refusal> {
	if (agentDir === undefined) return { refused: FORK_SOURCE_NOT_LOCAL, detail: "this host keeps no session folder" };
	if (isAbsolute(forkFrom)) {
		if ((await stat(forkFrom).catch(() => undefined))?.isFile() !== true)
			return { refused: FORK_SOURCE_NOT_FOUND, detail: "no session file at this path" };
		return await confined(forkFrom, agentDir, await readHeaderCwd(forkFrom));
	}
	const found = await findSessionFile({ agentDir, durableSessionId: forkFrom, hosted: host.registry.list() });
	if ("unknown" in found) return { refused: FORK_SOURCE_NOT_LOCAL };
	if ("ambiguous" in found) return { refused: FORK_SOURCE_NOT_FOUND, detail: "two session files carry this id" };
	// A session this host runs may have been opened from a file anywhere: an id is held to the same folder as a path.
	return await confined(found.found.sessionPath, agentDir, found.found.cwd === "" ? undefined : found.found.cwd);
}

/**
 * The real path of `file` (symlinks resolved) when it lies under this host's `<agentDir>/sessions` folder, with the
 * identity of the file it names now; anything else is refused as not local.
 */
async function confined(file: string, agentDir: string, cwd: string | undefined): Promise<ForkSource | Refusal> {
	const [resolved, root] = await Promise.all([
		realpath(file).catch(() => undefined),
		realpath(join(agentDir, "sessions")).catch(() => undefined),
	]);
	if (resolved === undefined || root === undefined || !within(root, resolved)) return OUTSIDE_FOLDER;
	const identity = await identityOf(resolved);
	if (identity === undefined) return { refused: FORK_SOURCE_NOT_FOUND, detail: "no session file at this path" };
	return { path: resolved, cwd, identity };
}

function within(root: string, path: string): boolean {
	const inside = relative(root, path);
	return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

async function identityOf(path: string): Promise<FileIdentity | undefined> {
	const found = await stat(path).catch(() => undefined);
	return found?.isFile() === true ? { dev: found.dev, ino: found.ino } : undefined;
}

/**
 * Whether the file the fork read is still the one checked: the same real path, inside the folder, and the same file
 * (device and inode), so a link or file swapped in between the check and the read is caught after the read.
 */
async function sameSource(source: ForkSource, agentDir: string): Promise<boolean> {
	const again = await confined(source.path, agentDir, source.cwd);
	return (
		"path" in again &&
		again.path === source.path &&
		again.identity.dev === source.identity.dev &&
		again.identity.ino === source.identity.ino
	);
}

/**
 * The fork `command.forkFrom` asks for, written as a new session file, or the refusal the open answers. A command
 * without `forkFrom` is not a fork (`undefined`).
 */
export async function forkForOpen(
	host: RouterContext,
	command: OpenSessionCommand,
): Promise<ForkedOpen | RpcResponse | undefined> {
	const forkFrom = command.forkFrom;
	if (forkFrom === undefined) return undefined;
	if (forkFrom.trim() === "")
		return error(
			command.id,
			"open_session",
			`${RPC_ERROR_INVALID_LAUNCH_PROFILE}: forkFrom must be a non-empty string`,
		);
	if (command.sessionPath !== undefined)
		return error(
			command.id,
			"open_session",
			`${RPC_ERROR_INVALID_LAUNCH_PROFILE}: forkFrom creates a new session; it cannot also open sessionPath`,
		);
	const agentDir = host.registry.agentDir ?? host.defaults.agentDir;
	const source = await forkSource(host, forkFrom, agentDir);
	if ("refused" in source)
		return error(command.id, "open_session", source.refused, {
			forkFrom,
			...(source.detail === undefined ? {} : { detail: source.detail }),
		});
	const cwd = command.cwd ?? source.cwd ?? host.defaults.cwd;
	let forked: SessionManager;
	try {
		forked = SessionManager.forkFrom(
			source.path,
			cwd,
			agentDir === undefined ? undefined : getDefaultSessionDir(cwd, agentDir),
			command.durableSessionId === undefined ? undefined : { id: command.durableSessionId },
		);
	} catch (cause) {
		return error(command.id, "open_session", FORK_SOURCE_NOT_FOUND, {
			forkFrom,
			detail: cause instanceof Error ? cause.message : String(cause),
		});
	}
	const file = forked.getSessionFile();
	if (file === undefined)
		return error(command.id, "open_session", FORK_SOURCE_NOT_FOUND, { forkFrom, detail: "the fork wrote no file" });
	// The source was checked before it was read: a link or file swapped in between is caught here, and the copy dropped.
	if (agentDir === undefined || !(await sameSource(source, agentDir))) {
		await rm(file, { force: true });
		return error(command.id, "open_session", OUTSIDE_FOLDER.refused, { forkFrom, detail: OUTSIDE_FOLDER.detail });
	}
	// A fork never carries the source's approval mode: only the mode this open names (or the host's default) applies.
	forked.appendCustomEntry("permission_mode", { preset: null, source: "fork" }, { startupBookkeeping: true });
	const { forkFrom: _forkFrom, ...open } = command;
	return {
		command: { ...open, sessionPath: file, cwd },
		discard: () => rm(file, { force: true }),
	};
}
