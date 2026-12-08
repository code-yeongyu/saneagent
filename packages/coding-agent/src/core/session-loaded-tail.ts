import { isLifecycleBookkeeping } from "./lifecycle-bookkeeping.ts";
import type { CompactionEntry, FileEntry, SessionEntry } from "./session-manager.ts";

/**
 * The part of a loaded session file the resident mirror keeps (senpi#3519).
 *
 * A reopened session needs only what its context is built from: the latest compaction on the
 * leaf's branch and everything from that compaction's first kept entry on. The entries before it
 * stay in the session file, where full-history readers (`getEntries`, `getTree`, `getEntry`,
 * branching to an old entry) already reload them, exactly as they do after a live compaction.
 */
export interface LoadedTail {
	/** The header, what a branch reader needs of the leaf's path before the kept window, and the window itself. */
	readonly retained: FileEntry[];
	/** Ids of the entries the mirror leaves out; a new entry must never reuse one. */
	readonly trimmedIds: readonly string[];
	/** How many entries at the end of `retained` are the file's own tail, in order (senpi#2537). */
	readonly windowLength: number;
}

/**
 * Returns the retained tail of `entries` as loaded from a session file, or undefined when the whole
 * file has to stay resident: no compaction on the leaf's branch, duplicated ids, a first kept entry
 * that is not on the leaf's branch, or an entry from the kept window on that branch whose parent is
 * outside it (a branch forked from before the window), which a trimmed mirror could not link.
 *
 * Retained entries are shallow copies: the prefix is relinked into one chain and the window's root
 * entries hang off its end, as `_trimMirrorAfterCompaction` links them after a live compaction.
 */
export function planLoadedTail(entries: readonly FileEntry[]): LoadedTail | undefined {
	const byId = new Map<string, SessionEntry>();
	let leaf: SessionEntry | undefined;
	for (const entry of entries) {
		if (entry.type === "session") continue;
		if (byId.has(entry.id)) return undefined;
		byId.set(entry.id, entry);
		leaf = entry;
	}
	const path = leafPath(leaf, byId);
	const compaction = path.find((entry): entry is CompactionEntry => entry.type === "compaction");
	if (compaction === undefined) return undefined;
	const pathIds = new Set(path.map((entry) => entry.id));
	if (!pathIds.has(compaction.firstKeptEntryId)) return undefined;
	const firstKeptIndex = entries.findIndex(
		(entry) => entry.type !== "session" && entry.id === compaction.firstKeptEntryId,
	);
	const firstKept = entries[firstKeptIndex];
	if (firstKept === undefined || firstKept.type === "session") return undefined;
	const boundaryParent = firstKept.parentId;

	const window = entries.slice(firstKeptIndex).filter((entry): entry is SessionEntry => entry.type !== "session");
	const windowIds = new Set(window.map((entry) => entry.id));
	for (const entry of window) {
		if (entry.parentId !== null && entry.parentId !== boundaryParent && !windowIds.has(entry.parentId))
			return undefined;
	}

	const header = entries.find((entry) => entry.type === "session");
	const prefix = retainedBeforeWindow(entries.slice(0, firstKeptIndex), pathIds);
	const retained: FileEntry[] = header === undefined ? [] : [header];
	let parentId: string | null = null;
	for (const entry of prefix) {
		retained.push({ ...entry, parentId });
		parentId = entry.id;
	}
	for (const entry of window) {
		retained.push(entry.parentId === boundaryParent ? { ...entry, parentId } : entry);
	}

	const retainedIds = new Set([...prefix, ...window].map((entry) => entry.id));
	const trimmedIds = [...byId.keys()].filter((id) => !retainedIds.has(id));
	return trimmedIds.length === 0 ? undefined : { retained, trimmedIds, windowLength: window.length };
}

/**
 * What the resident mirror keeps from before a compaction's kept window, after a live compaction and on reopen
 * alike, in file order: every label and session name, which describe the whole session rather than one branch, and
 * of the leaf path's other entries the newest of each kind (each `customType` for a custom entry) - the model and
 * thinking level the window starts from, the latest compaction, an extension's latest state marker, which is what a
 * branch reader walking back for the newest one finds. Conversation (`message`, `custom_message`) is what the
 * compaction summarized, and lifecycle bookkeeping is folded from the whole history (senpi#7596); both, and every
 * older marker of a kind, stay in the file, where full-history reads and `reduceHistory` folds get them. Without the
 * newest-per-kind bound the mirror grew with the session's age: a 32-compaction orchestrator kept 11,486 pre-window
 * entries, 54.6 MB of live heap against 9.4 MB (senpi#8168).
 */
export function retainedBeforeWindow(prefix: readonly FileEntry[], pathIds: ReadonlySet<string>): SessionEntry[] {
	const newestOfKind = new Map<string, string>();
	for (const entry of prefix) {
		if (entry.type === "session" || !pathIds.has(entry.id) || !isStateBeforeWindow(entry)) continue;
		newestOfKind.set(entry.type === "custom" ? `custom:${entry.customType}` : entry.type, entry.id);
	}
	const kept = new Set(newestOfKind.values());
	return prefix.filter(
		(entry): entry is SessionEntry =>
			entry.type !== "session" && (entry.type === "label" || entry.type === "session_info" || kept.has(entry.id)),
	);
}

function isStateBeforeWindow(entry: SessionEntry): boolean {
	return entry.type !== "message" && entry.type !== "custom_message" && !isLifecycleBookkeeping(entry);
}

function leafPath(leaf: SessionEntry | undefined, byId: ReadonlyMap<string, SessionEntry>): SessionEntry[] {
	const path: SessionEntry[] = [];
	const visited = new Set<string>();
	let current = leaf;
	while (current !== undefined && !visited.has(current.id)) {
		visited.add(current.id);
		path.push(current);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	return path;
}
