import { dirname } from "node:path";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import { canonicalizePathStrict, resolvePath } from "../utils/paths.ts";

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

/**
 * The canonical folder the trust store keys a decision by: the store's file entries, this log, and every reader of a
 * folder's trust use this one key, so a folder opened through a symlink and the same folder saved by its real path agree.
 */
export function projectTrustKey(cwd: string): string {
	const resolved = resolvePath(cwd);
	try {
		return canonicalizePathStrict(resolved);
	} catch {
		// A workspace path the filesystem will not confirm must not be keyed by its raw
		// spelling: that is how a decision recorded for one directory leaks to another
		// that merely writes the same way. Returning the resolved-but-unconfirmed path
		// keeps the lookup total, and because no stored key can match a location the
		// kernel does not agree on, the effect is "ask again" rather than "inherit".
		return resolved;
	}
}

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
 * True when the nearest folder at or above `key` (a `projectTrustKey`) that this realm saved a decision for was saved
 * "Do not trust" after `since`. The walk stops at that folder, as the store's nearest-entry lookup does.
 */
export function trustWithdrawnSince(key: string, since: number): boolean {
	if (since === writeLog.sequence()) return false;
	for (let dir = key; ; dir = dirname(dir)) {
		const write = writeLog.latest(dir);
		if (write !== undefined) return write.sequence > since && write.decision === false;
		if (dirname(dir) === dir) return false;
	}
}
