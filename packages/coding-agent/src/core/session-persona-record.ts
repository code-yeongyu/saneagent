import { dirname, resolve } from "node:path";
import { resolveMovedPath } from "./extensions/builtin/moved-path-guard/resolve.ts";
import { fsJournalDurability, type JournalDurability } from "./pending-input-journal.ts";
import type { HistoryReducer } from "./session-history-reduce.ts";
import type { SessionManager } from "./session-manager.ts";
import { frozenPersona, type SessionPersona, samePersona, sessionPersonaError } from "./session-persona.ts";

/**
 * A session's persona, recorded IN its file (senpi#7979). The persona and the folder it was opened in are written as one
 * `session-persona` custom entry before the session's first turn, so every later open of the file (a reopen by path, a
 * restore after a park or a handoff, a fresh host, `--session`, a switch) runs under it whatever the opener names. The
 * first record decides; later opens never write another.
 */
const SESSION_PERSONA_ENTRY_TYPE = "session-persona";

/**
 * Why an open of a persona session is refused:
 * - `persona_mismatch`: the open names another persona than the file records;
 * - `persona_cwd_mismatch`: the session would work in another folder than the one its persona was recorded for;
 * - `persona_record_invalid`: the file's record cannot be restored (malformed);
 * - `persona_record_unwritten`: the record could not be made durable before the session starts.
 */
export type SessionPersonaRefusal =
	| "persona_mismatch"
	| "persona_cwd_mismatch"
	| "persona_record_invalid"
	| "persona_record_unwritten";

export class SessionPersonaRefusedError extends Error {
	readonly reason: SessionPersonaRefusal;
	/** The folder the file records, for `persona_cwd_mismatch`. */
	readonly recordedCwd: string | undefined;

	constructor(reason: SessionPersonaRefusal, detail: string, recordedCwd?: string) {
		super(`${reason}: ${detail}`);
		this.name = "SessionPersonaRefusedError";
		this.reason = reason;
		this.recordedCwd = recordedCwd;
	}
}

interface PersonaRecord {
	readonly persona: SessionPersona;
	readonly cwd: string;
}

type RecordingSession = Pick<
	SessionManager,
	"appendCustomEntry" | "getSessionFile" | "isPersisted" | "isTranscriptFlushed" | "persistHeaderNow" | "reduceHistory"
>;

interface FirstRecord {
	found: boolean;
	data: unknown;
}

/** The data of the first record in the whole history (every branch): a fork or clone carries its source's. */
const firstPersonaRecord: HistoryReducer<FirstRecord> = {
	initial: () => ({ found: false, data: undefined }),
	add: (state, entry) => {
		if (state.found || entry.type !== "custom" || entry.customType !== SESSION_PERSONA_ENTRY_TYPE) return state;
		state.found = true;
		state.data = entry.data;
		return state;
	},
};

function parseRecord(data: unknown): PersonaRecord {
	const record =
		typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
	const { persona, cwd } = record;
	if (persona === undefined || sessionPersonaError(persona) !== undefined || typeof cwd !== "string" || cwd === "")
		throw new SessionPersonaRefusedError(
			"persona_record_invalid",
			"the session file records a persona this engine cannot restore",
		);
	return { persona: frozenPersona(persona as SessionPersona), cwd };
}

function sameFolder(cwd: string, recorded: string): boolean {
	const here = resolve(cwd);
	return here === resolve(recorded) || here === resolve(resolveMovedPath(recorded));
}

/**
 * The persona a session runs under: the one its file records, else the one its opener names (recorded now, before
 * any turn). Throws `SessionPersonaRefusedError` rather than ever returning less than the file records: a different
 * persona, a different folder, a record it cannot read, or a record it could not make durable.
 */
export async function durableSessionPersona(
	session: RecordingSession,
	requested: SessionPersona | undefined,
	cwd: string,
	durability: JournalDurability = fsJournalDurability(),
): Promise<SessionPersona | undefined> {
	const first = await session.reduceHistory(firstPersonaRecord);
	if (first.found) {
		const recorded = parseRecord(first.data);
		if (requested !== undefined && !samePersona(requested, recorded.persona))
			throw new SessionPersonaRefusedError("persona_mismatch", "the session file records another persona");
		if (!sameFolder(cwd, recorded.cwd))
			throw new SessionPersonaRefusedError(
				"persona_cwd_mismatch",
				`the session's persona was recorded for ${recorded.cwd}, not ${cwd}`,
				recorded.cwd,
			);
		return recorded.persona;
	}
	if (requested === undefined) return undefined;
	await recordPersona(session, { persona: frozenPersona(requested), cwd }, durability);
	return requested;
}

/**
 * Writes the record, synced, before the session starts. The header is forced so the entry reaches the file itself
 * rather than the buffer that waits for the first message, and the entry is not startup bookkeeping, so the file
 * outlives a close before any turn. A session without persistence keeps the record in memory, like the rest of it.
 */
async function recordPersona(
	session: RecordingSession,
	record: PersonaRecord,
	durability: JournalDurability,
): Promise<void> {
	if (!session.isPersisted()) {
		session.appendCustomEntry(SESSION_PERSONA_ENTRY_TYPE, record);
		return;
	}
	await session.persistHeaderNow();
	const file = session.getSessionFile();
	if (file === undefined || !session.isTranscriptFlushed())
		throw new SessionPersonaRefusedError(
			"persona_record_unwritten",
			`the persona could not be written to the session file (${file ?? "no file"})`,
		);
	session.appendCustomEntry(SESSION_PERSONA_ENTRY_TYPE, record);
	await durability.syncFile(file);
	await durability.syncDirectory(dirname(file));
}
