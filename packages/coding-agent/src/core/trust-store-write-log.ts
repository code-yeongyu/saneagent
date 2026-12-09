import { dirname } from "node:path";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import { resolvePath } from "../utils/paths.ts";

type SavedDecision = boolean | null | "no_inherit";

/**
 * The decisions saved through `ProjectTrustStore` in this realm, by any engine copy, newest per store key, so a settings
 * manager learns of a saved "Do not trust" at its next read without touching the disk.
 */
interface TrustStoreWriteLog {
	readonly sequence: () => number;
	readonly record: (updates: readonly { readonly key: string; readonly decision: SavedDecision }[]) => void;
	readonly latest: (key: string) => { readonly sequence: number; readonly decision: SavedDecision } | undefined;
}

const writeLog = realmRegistry(
	"@code-yeongyu/senpi/trust-store-write-log/v1",
	(): TrustStoreWriteLog => {
		const latestWrite = new Map<string, { readonly sequence: number; readonly decision: SavedDecision }>();
		let sequence = 0;
		return {
			sequence: () => sequence,
			record: (updates) => {
				sequence += 1;
				for (const { key, decision } of updates) latestWrite.set(key, { sequence, decision });
			},
			latest: (key) => latestWrite.get(key),
		};
	},
	(value): value is TrustStoreWriteLog => hasFunctions(value, ["sequence", "record", "latest"]),
);

export function trustStoreWriteSequence(): number {
	return writeLog.sequence();
}

/** Called by the store after a write, with each update keyed as the store keys it. */
export function recordTrustStoreWrites(
	updates: readonly { readonly key: string; readonly decision: SavedDecision }[],
): void {
	writeLog.record(updates);
}

/**
 * True when the nearest folder at or above `cwd` that this realm saved a decision for was saved "Do not trust" after
 * `since`. The walk stops at that folder, as the store's nearest-entry lookup does.
 */
export function trustWithdrawnSince(cwd: string, since: number): boolean {
	if (since === writeLog.sequence()) return false;
	for (let dir = resolvePath(cwd); ; dir = dirname(dir)) {
		const write = writeLog.latest(dir);
		if (write !== undefined) return write.sequence > since && write.decision === false;
		if (dirname(dir) === dir) return false;
	}
}
