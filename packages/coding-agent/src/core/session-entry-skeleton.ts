/**
 * The resident form of a loaded session entry (senpi#3968, senpi#7746).
 *
 * An entry in the live window keeps its whole shape: every string of at least `PAGED_MIN_CHARS` becomes the entry's
 * page token, and the short values many entries repeat (roles, apis, providers, models, stop reasons, tool names) share
 * one copy per load instead of one per entry. The session's synchronous readers and writers see exactly the shape they
 * always did. System prompts (a system message and a compaction's `systemMessage`) stay whole: `appendCompaction`
 * copies the live one synchronously.
 *
 * An entry outside the live window of a trimmed mirror is only ever read through a whole-history read, which fills it
 * from its line: it keeps its ids, type and timestamp and its page token, nothing else, so a long session's history
 * costs memory per entry, short turns included.
 */
import type { FileEntry } from "./session-manager.ts";

/** A string this long or longer stays on disk. */
const PAGED_MIN_CHARS = 1024;
/** Top-level fields the session reads structurally; they are never paged. */
const STRUCTURAL_FIELDS: ReadonlySet<string> = new Set([
	"type",
	"id",
	"parentId",
	"timestamp",
	"targetId",
	"fromId",
	"firstKeptEntryId",
	"customType",
	"label",
	"name",
]);
/** Short values many entries repeat; a load keeps one copy of each instead of one per entry. */
const INTERNED_FIELDS: ReadonlySet<string> = new Set([
	"type",
	"role",
	"api",
	"provider",
	"model",
	"modelId",
	"stopReason",
	"rawStopReason",
	"toolName",
	"customType",
	"thinkingLevel",
	"providerThinkingLevel",
	"reason",
]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isSystemPrompt = (entry: FileEntry, key: string, value: unknown): boolean =>
	key === "systemMessage" ||
	(entry.type === "message" && key === "message" && isObject(value) && value.role === "system");

/** The resident copy of a just-parsed entry, and whether any of it is paged (it then holds `token`). */
export function skeletonOf<T extends FileEntry>(
	entry: T,
	token: string,
	interned: Map<string, string>,
): { readonly entry: T; readonly paged: boolean } {
	const state = { paged: false };
	const copy = { ...entry };
	for (const [key, value] of Object.entries(entry)) {
		if (isSystemPrompt(entry, key, value)) continue;
		Reflect.set(copy, key, residentValue(key, value, STRUCTURAL_FIELDS.has(key), token, interned, state));
	}
	return { entry: copy, paged: state.paged };
}

function residentValue(
	key: string,
	value: unknown,
	structural: boolean,
	token: string,
	interned: Map<string, string>,
	state: { paged: boolean },
): unknown {
	if (typeof value === "string") {
		if (!structural && value.length >= PAGED_MIN_CHARS) {
			state.paged = true;
			return token;
		}
		if (!INTERNED_FIELDS.has(key)) return value;
		const known = interned.get(value);
		if (known !== undefined) return known;
		interned.set(value, value);
		return value;
	}
	if (!isObject(value)) return value;
	const copy: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
	for (const [childKey, child] of Object.entries(value))
		Reflect.set(copy, childKey, residentValue(childKey, child, false, token, interned, state));
	return copy;
}

/** What a trimmed mirror's whole history keeps of an entry outside the live window: its ids, type, timestamp, token. */
export function historyStub<T extends FileEntry>(entry: T, token: string): T {
	if (entry.type === "session") return entry;
	const stub = { ...entry };
	for (const key of Object.keys(entry)) {
		if (key !== "type" && key !== "id" && key !== "parentId" && key !== "timestamp")
			Reflect.deleteProperty(stub, key);
	}
	Reflect.set(stub, entry.type === "message" ? "message" : "body", token);
	return stub;
}

/**
 * The entry a resident form stands for: its line as the file holds it, with the resident form's top-level scalars on
 * top. Those are the mirror's structure (a rewrite may have moved an entry's parent) and win; everything nested comes
 * from the line.
 */
export function overlaySkeleton<T extends FileEntry>(skeleton: T, line: FileEntry, token: string): T {
	const entry = { ...skeleton };
	for (const key of Object.keys(entry)) Reflect.deleteProperty(entry, key);
	Object.assign(entry, line);
	for (const [key, value] of Object.entries(skeleton)) {
		if (value !== token && !isObject(value)) Reflect.set(entry, key, value);
	}
	return entry;
}
