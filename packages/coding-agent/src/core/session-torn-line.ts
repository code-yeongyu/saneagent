/**
 * A committed entry that shares a line with a torn write (senpi#3904).
 *
 * Session writers share no lock. When one write stops part-way, another writer's O_APPEND entry can land right after
 * the fragment, before the first writer ends that line, so one physical line holds `<fragment><entry>`. Nothing a
 * writer does afterwards can move bytes that are already there, so the reader recovers the entry: it is the last `{`
 * from which the rest of the line parses as one whole entry. An object nested inside that entry never reaches the
 * line end on its own (its parent's closing bytes follow it), so the search cannot stop inside the entry, and the
 * fragment, which was never committed, is still skipped.
 */

/** A whole session line: a header, or an entry with its id, parent and time (`SessionEntryBase`). */
function isWholeEntry(value: unknown): value is { type: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entry = value as { type?: unknown; id?: unknown; parentId?: unknown; timestamp?: unknown };
	if (typeof entry.type !== "string" || typeof entry.id !== "string") return false;
	if (entry.type === "session") return true;
	return (entry.parentId === null || typeof entry.parentId === "string") && typeof entry.timestamp === "string";
}

/**
 * The entry that follows an unparsable prefix on `line`, with the index it starts at, or undefined when the line holds
 * none. Call it only for a line that failed to parse whole.
 */
export function entryAfterTornPrefix<T>(line: string): { readonly entry: T; readonly start: number } | undefined {
	for (let start = line.lastIndexOf("{"); start > 0; start = line.lastIndexOf("{", start - 1)) {
		let value: unknown;
		try {
			value = JSON.parse(line.slice(start));
		} catch {
			continue;
		}
		// Anything that starts further left would have to close after this value, past the line end.
		return isWholeEntry(value) ? { entry: value as T, start } : undefined;
	}
	return undefined;
}
