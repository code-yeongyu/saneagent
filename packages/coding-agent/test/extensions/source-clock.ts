import { statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A whole-second mtime, so restoring it after an edit leaves `mtimeNs` byte-identical. */
export const PINNED_MTIME_S = 1_700_000_000;

export function pinMtime(path: string): void {
	utimesSync(path, PINNED_MTIME_S, PINNED_MTIME_S);
}

/**
 * Waits until the filesystem stamps a ctime later than `after` (its clock ticks coarsely), observed on a probe file,
 * so an inode change made next is guaranteed a different ctime. Bounded by attempts, not by elapsed time.
 */
export function untilFilesystemClockPasses(root: string, after: bigint): void {
	const probe = join(root, ".clock-probe");
	for (let attempt = 0; attempt < 1_000_000; attempt++) {
		writeFileSync(probe, String(attempt));
		if (statSync(probe, { bigint: true }).ctimeNs > after) return;
	}
	throw new Error("filesystem ctime never advanced");
}
