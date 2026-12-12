import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { errorCode } from "./extensions/builtin/terminal/lease-file.ts";
import { sessionFenceFile } from "./session-write-fence.ts";

// omo#16533: a record is published once when a session is opened, but another process can remove it while this one
// still holds the session (a second host that opened the same session unloads it and takes the emptied directory with
// it). Nothing else would ever publish it again, so every proof of who holds the session fails until this process
// exits. Each held record is watched and published again once it is gone. A watch, not a repeating timer: a timer
// never runs out, and a test that runs every pending timer would spin on it forever (issue-3140-runtime-prewarm).

interface HeldRecord {
	readonly holderDir: string;
	readonly identity: string;
	readonly sessionFile: string;
	/** The session file's write-fence token when the record was published; a takeover replaces it (senpi#3652). */
	readonly fence: Promise<string>;
}

const heldRecords = new Map<string, HeldRecord>();
const watches = new Map<string, { readonly watcher: FSWatcher; readonly records: Set<string> }>();
// A put-back waits out the removal that triggered it: a session directory being deleted reports its holder record gone
// before the delete is done, and writing it back then would fail the delete (ENOTEMPTY) and revive the session.
const PUT_BACK_DELAY_MS = 250;
let pendingPutBack: ReturnType<typeof setTimeout> | undefined;

const holdersRootOf = (holderDir: string): string => dirname(holderDir);
const sessionDirOf = (holderDir: string): string => dirname(dirname(holderDir));

async function readIfPresent(record: string): Promise<string | undefined> {
	return readFile(record, "utf8").catch((cause: unknown) => {
		if (errorCode(cause) === "ENOENT") return undefined;
		throw cause;
	});
}

/** The session's write-fence token; empty for a session never taken over, as `readSessionFence` reads it. */
async function fenceToken(sessionFile: string): Promise<string> {
	return (await readIfPresent(sessionFenceFile(sessionFile)))?.trim() ?? "";
}

/** Creates `path` when missing; false when its parent is gone. Never creates the parent. */
async function ensureDir(path: string): Promise<boolean> {
	try {
		await mkdir(path);
		return true;
	} catch (cause) {
		const code = errorCode(cause);
		if (code === "EEXIST") return true;
		if (code === "ENOENT") return false;
		throw cause;
	}
}

/** Whether a takeover advanced the session's write fence since this hold published its record. */
async function revoked({ sessionFile, fence }: HeldRecord): Promise<boolean> {
	return (await fenceToken(sessionFile)) !== (await fence);
}

/**
 * Writes `record` back. The holder directories are created again when the whole `session-holders` tree went, one level
 * at a time and never the session's own directory: a session whose directory was removed is gone, never this process's
 * to bring back.
 */
async function putBack(record: string, held: HeldRecord): Promise<boolean> {
	const { holderDir, identity } = held;
	if (!(await ensureDir(holdersRootOf(holderDir))) || !(await ensureDir(holderDir))) return false;
	const temp = `${record}.${randomUUID().slice(0, 8)}.tmp`;
	await writeFile(temp, identity);
	await rename(temp, record);
	// Released while this write was in flight: the record must not outlive its hold.
	if (!heldRecords.has(record)) await unlink(record).catch(() => {});
	// Revoked while this write was in flight (review of senpi#8520): a takeover that advanced the fence after the check
	// in `repairOne` may already have finished, so the rename above resurrected a record it removed. A takeover advances
	// the fence before it removes a record (`liveHolders`), so a fence still unchanged here means any takeover's removal
	// comes after this rename and takes the record with it; a moved fence means this write is withdrawn.
	if (await revoked(held)) {
		stopKeepingHolderRecord(record);
		await unlink(record).catch((cause: unknown) => {
			if (errorCode(cause) !== "ENOENT") throw cause;
		});
		return false;
	}
	return true;
}

/**
 * Re-publishes every record this process still holds that is missing from disk; returns how many it restored. A record
 * another writer replaced is no longer this hold's to guard: only one that disappeared is put back.
 */
export async function republishLostHolderRecords(): Promise<number> {
	let restored = 0;
	for (const [record, held] of [...heldRecords]) {
		// One record that cannot be read or written back (a full disk, a file where its directory was) must neither stop
		// the others from being restored nor escape into the holding process.
		const outcome = await repairOne(record, held).catch((cause: unknown) => {
			process.stderr.write(`senpi session holder record ${record} could not be put back: ${String(cause)}\n`);
			return false;
		});
		if (outcome) restored += 1;
	}
	return restored;
}

/**
 * Puts `record` back when it is missing; true when it was restored. A record removed by a takeover is not lost but
 * revoked: `liveHolders()` advances the session's write fence before it removes a holder it judged gone (senpi#3658).
 * A holder whose fence token changed since it published stops guarding the record for good, so a frozen process that
 * resumes never reclaims a session another generation took over.
 */
async function repairOne(record: string, held: HeldRecord): Promise<boolean> {
	const content = await readIfPresent(record);
	if (content !== undefined) {
		if (content !== held.identity) stopKeepingHolderRecord(record);
		return false;
	}
	if (await revoked(held)) {
		stopKeepingHolderRecord(record);
		return false;
	}
	if (!heldRecords.has(record) || !(await putBack(record, held))) return false;
	watchPath(held.holderDir, record);
	return true;
}

function schedulePutBack(): void {
	if (pendingPutBack !== undefined) return;
	pendingPutBack = setTimeout(() => {
		pendingPutBack = undefined;
		republishLostHolderRecords().catch((cause: unknown) => {
			process.stderr.write(`senpi session holder record republish failed: ${String(cause)}\n`);
		});
	}, PUT_BACK_DELAY_MS);
	pendingPutBack.unref?.();
}

/** Watches `path` for `record`; a watch whose directory was removed is dropped and taken again at the next put-back. */
function watchPath(path: string, record: string, filter?: (name: string | null) => boolean): void {
	const known = watches.get(path);
	if (known !== undefined) {
		known.records.add(record);
		return;
	}
	let watcher: FSWatcher;
	try {
		watcher = watch(path, { persistent: false }, (_event, name) => {
			if (filter === undefined || filter(name)) schedulePutBack();
		});
	} catch (cause) {
		if (errorCode(cause) !== "ENOENT") throw cause;
		return;
	}
	watcher.on("error", () => {
		watcher.close();
		watches.delete(path);
		schedulePutBack();
	});
	watches.set(path, { watcher, records: new Set([record]) });
}

/** Keeps `record` published while this process holds `sessionFile`, with `identity` as its content. */
export function keepHolderRecordPublished(record: string, identity: string, sessionFile: string): void {
	const holderDir = dirname(record);
	const fence = fenceToken(sessionFile).catch(() => "");
	heldRecords.set(record, { holderDir, identity, sessionFile, fence });
	watchPath(holderDir, record);
	// A removal of the whole `session-holders` tree takes the holder directory's own watch with it.
	watchPath(sessionDirOf(holderDir), record, (name) => name === null || name === "session-holders");
}

/** Stops re-publishing `record` once its last hold is released. */
export function stopKeepingHolderRecord(record: string): void {
	heldRecords.delete(record);
	for (const [path, { watcher, records }] of watches) {
		if (!records.delete(record) || records.size > 0) continue;
		watcher.close();
		watches.delete(path);
	}
	if (heldRecords.size > 0 || pendingPutBack === undefined) return;
	clearTimeout(pendingPutBack);
	pendingPutBack = undefined;
}
