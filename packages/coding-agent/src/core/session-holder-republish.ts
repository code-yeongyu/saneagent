import { existsSync, type FSWatcher, readFileSync, watch } from "node:fs";
import { dirname } from "node:path";
import { errorCode } from "./extensions/builtin/terminal/lease-file.ts";

// omo#16533: a record is published once when a session is opened, but another process can remove it while this one
// still holds the session (a second host that opened the same session unloads it and takes the emptied directory with
// it). Nothing else would ever publish it again, so every proof of who holds the session fails until this process
// exits. Each held record is watched and published again the moment it is gone. A watch, not a repeating timer: a timer
// never runs out, and a test that runs every pending timer would spin on it forever (issue-3140-runtime-prewarm).

interface HeldRecord {
	readonly publish: () => void;
	readonly identity: string;
	readonly sessionDir: string;
}

const heldRecords = new Map<string, HeldRecord>();
const watches = new Map<string, { readonly watcher: FSWatcher; readonly records: Set<string> }>();

const holderDirOf = (record: string): string => dirname(record);
const sessionDirOf = (record: string): string => dirname(dirname(dirname(record)));

function readIfPresent(record: string): string | undefined {
	try {
		return readFileSync(record, "utf8");
	} catch (cause) {
		if (errorCode(cause) === "ENOENT") return undefined;
		throw cause;
	}
}

/**
 * Re-publishes every record this process still holds that is missing from disk; returns how many it restored. The
 * holder directory is created again when the whole `session-holders` tree went, but only while the session's own
 * directory exists: a session whose directory was removed is gone, never this process's to bring back. A record another
 * writer replaced is no longer this hold's to guard: only one that disappeared is put back.
 */
export function republishLostHolderRecords(): number {
	let restored = 0;
	for (const [record, held] of [...heldRecords]) {
		const content = readIfPresent(record);
		if (content !== undefined) {
			if (content !== held.identity) stopKeepingHolderRecord(record);
			continue;
		}
		if (!existsSync(held.sessionDir)) continue;
		held.publish();
		restored += 1;
		watchPath(holderDirOf(record), record);
	}
	return restored;
}

function onChange(): void {
	try {
		republishLostHolderRecords();
	} catch (cause) {
		process.stderr.write(`senpi session holder record republish failed: ${String(cause)}\n`);
	}
}

/**
 * Watches `path` for `record` until the record is released. A watch whose directory was removed ends with an error; it
 * is dropped and taken again the next time the record is published there.
 */
function watchPath(path: string, record: string, filter?: (name: string | null) => boolean): void {
	const known = watches.get(path);
	if (known !== undefined) {
		known.records.add(record);
		return;
	}
	let watcher: FSWatcher;
	try {
		watcher = watch(path, { persistent: false }, (_event, name) => {
			if (filter === undefined || filter(name)) onChange();
		});
	} catch (cause) {
		if (errorCode(cause) !== "ENOENT") throw cause;
		return;
	}
	watcher.on("error", () => {
		watcher.close();
		watches.delete(path);
		onChange();
	});
	watches.set(path, { watcher, records: new Set([record]) });
}

function unwatch(record: string): void {
	for (const [path, { watcher, records }] of watches) {
		if (!records.delete(record) || records.size > 0) continue;
		watcher.close();
		watches.delete(path);
	}
}

/** Keeps `record` published while this process holds it; `publish` writes `identity` to it again. */
export function keepHolderRecordPublished(record: string, identity: string, publish: () => void): void {
	const sessionDir = sessionDirOf(record);
	heldRecords.set(record, { publish, identity, sessionDir });
	watchPath(holderDirOf(record), record);
	// A removal of the whole `session-holders` tree takes the holder directory's own watch with it.
	watchPath(sessionDir, record, (name) => name === null || name === "session-holders");
}

/** Stops re-publishing `record` once its last hold is released. */
export function stopKeepingHolderRecord(record: string): void {
	heldRecords.delete(record);
	unwatch(record);
}
