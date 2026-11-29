/**
 * The history stub of a loaded session entry (senpi#7746). A trimmed mirror's whole history is read only through
 * whole-history reads, which fill every entry from its line, so an entry outside the live window keeps only its ids,
 * type and timestamp and its line token: a long session's history costs memory per entry, short turns included.
 */
import type { FileEntry } from "./session-manager.ts";

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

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
