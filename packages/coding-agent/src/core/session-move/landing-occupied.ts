/**
 * Whether a move's landing file is taken (senpi#6471). A file there that holds another session, or a copy of the moved
 * session that can still be written, occupies it; so does anything else by that name that is not this session's file. A sealed predecessor of the moved session does not: the import
 * replaces that one. Both steps ask this one question, so they cannot come to disagree: `prepare` asks before the
 * source releases and only reads, and the import asks again inside its commit, because the folder can change between.
 */
import type { Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { loadEntriesFromFileAsync } from "../session-manager.ts";
import { headerSessionId, sessionOwnership } from "./ownership.ts";

export class MoveTargetOccupiedError extends Error {
	readonly code = "move_target_occupied";

	constructor(target: string) {
		super(
			`A session that can still be written already sits at ${target}; the moved session was not imported over it. Close or move that session first, then send it again.`,
		);
		this.name = "MoveTargetOccupiedError";
	}
}

/** What stands where a moved session would land: nothing, its own sealed predecessor, or something that keeps the place. */
export type LandingFile = "free" | "predecessor" | "occupied";

/**
 * What stands at `target`, without following a link; `undefined` only for "nothing by that name". Any other failure to
 * look is thrown: a place that cannot be looked at is never free.
 */
async function nameAt(target: string): Promise<Stats | undefined> {
	try {
		return await lstat(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function landingFile(target: string, sessionId: string): Promise<LandingFile> {
	const stands = await nameAt(target);
	if (stands === undefined) return "free";
	// A link (wherever it leads, even to a sealed copy of this session) or any other non-file keeps the name: only a
	// regular file is ever read, and only a regular file can be a predecessor the import replaces.
	if (!stands.isFile()) return "occupied";
	const entries = await loadEntriesFromFileAsync(target);
	return headerSessionId(entries) !== sessionId || sessionOwnership(entries).writable ? "occupied" : "predecessor";
}
