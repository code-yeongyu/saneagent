import { existsSync } from "node:fs";

// omo#16533: a record is published once when a session is opened, but another process can remove it while this one
// still holds the session (a second host that opened the same session unloads it and takes the emptied directory with
// it). Nothing else would ever publish it again, so every proof of who holds the session fails until this process
// exits. Each held record is re-checked on a timer and re-published when it is gone.

const REPUBLISH_INTERVAL_MS = 30_000;

const heldRecords = new Map<string, () => void>();
let timer: ReturnType<typeof setInterval> | undefined;

/** Re-publishes every record this process still holds that is missing from disk; returns how many it restored. */
export function republishLostHolderRecords(): number {
	let restored = 0;
	for (const [record, publish] of heldRecords) {
		if (existsSync(record)) continue;
		publish();
		restored += 1;
	}
	return restored;
}

/** Keeps `record` published while this process holds it; `publish` writes it again. */
export function keepHolderRecordPublished(record: string, publish: () => void): void {
	heldRecords.set(record, publish);
	if (timer !== undefined) return;
	timer = setInterval(republishLostHolderRecords, REPUBLISH_INTERVAL_MS);
	timer.unref();
}

/** Stops re-publishing `record` once its last hold is released. */
export function stopKeepingHolderRecord(record: string): void {
	heldRecords.delete(record);
	if (heldRecords.size > 0 || timer === undefined) return;
	clearInterval(timer);
	timer = undefined;
}
