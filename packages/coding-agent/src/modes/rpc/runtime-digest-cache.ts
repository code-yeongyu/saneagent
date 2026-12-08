/**
 * Per-file SHA-256 digests of the runtime files `runtimeBuildId` covers, remembered across host starts
 * (senpi#7810). A compiled host digests its whole executable (about 260 MB) on every start, about 350 ms
 * of a cold host start. A file whose identity is unchanged keeps its digest; any change to it reads and
 * digests it again.
 *
 * Identity is the real path, size, mtime and ctime in nanoseconds, device and inode. That identity
 * alone does not prove the contents unchanged: a filesystem stamps times from a coarse clock (a kernel
 * tick, or a whole second or two on some filesystems), so a same-size rewrite in place within one tick
 * keeps every field, inode included (senpi#7961). A digest is therefore only remembered, and only
 * served, for a file whose later of mtime and ctime is more than `SETTLE_NS` old (git's "racily clean"
 * rule, as in `skill-source-cache.ts` and `extension-module-cache.ts`): any later write stamps a newer
 * ctime, which userland cannot set back, so a settled identity can no longer hide a change. A freshly
 * written file is simply digested every time until it settles. The cache is one owner-only file; one
 * that is missing, unreadable, foreign or malformed is ignored and rewritten, never trusted.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { readJsonObject, writeJsonAtomic } from "./host-state-json.ts";

/** 2: ctime joined the identity; schema-1 entries could have been remembered inside the racy window. */
const SCHEMA = 2;
/** Bounds the file: a cache entry per distinct runtime file identity, the oldest dropped past this. */
const MAX_ENTRIES = 4_096;
/** Older than the coarsest common timestamp granularity (2 s on FAT), so a settled file's next write moves its ctime. */
const SETTLE_NS = 2_000_000_000n;

interface Entry {
	readonly key: string;
	readonly digest: string;
}

export interface RuntimeDigestCache {
	/** The SHA-256 hex digest of `file`'s contents, from the cache while its identity is unchanged. */
	digest(file: string): Promise<string>;
	/** Writes what was learned; a write that fails leaves the next start to digest again. */
	save(): Promise<void>;
}

interface Identity {
	readonly key: string;
	/** Last modified before the racy window, so its key cannot outlive a change to its contents. */
	readonly settled: boolean;
}

async function identityOf(file: string, nowMs: number): Promise<Identity> {
	const real = await realpath(file);
	const info = await stat(real, { bigint: true });
	const key = JSON.stringify([
		real,
		info.size.toString(),
		info.mtimeNs.toString(),
		info.ctimeNs.toString(),
		info.dev.toString(),
		info.ino.toString(),
	]);
	const changed = info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs;
	return { key, settled: changed < BigInt(nowMs) * 1_000_000n - SETTLE_NS };
}

function parseEntries(raw: Record<string, unknown> | undefined): Map<string, string> {
	const entries = new Map<string, string>();
	if (raw === undefined || raw.schema !== SCHEMA || !Array.isArray(raw.entries)) return entries;
	for (const value of raw.entries) {
		if (typeof value !== "object" || value === null) continue;
		const { key, digest } = value as Partial<Entry>;
		if (typeof key === "string" && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest))
			entries.set(key, digest);
	}
	return entries;
}

/** `now` judges whether a file has settled; tests pass a later clock to stand for a later host start. */
export async function openRuntimeDigestCache(
	path: string,
	now: () => number = Date.now,
): Promise<RuntimeDigestCache> {
	const known = parseEntries(await readJsonObject(path));
	const fresh = new Map<string, string>();
	let changed = false;
	return {
		async digest(file) {
			const { key, settled } = await identityOf(file, now());
			const cached = settled ? (known.get(key) ?? fresh.get(key)) : undefined;
			if (cached !== undefined) {
				fresh.set(key, cached);
				return cached;
			}
			const digest = createHash("sha256")
				.update(await readFile(file))
				.digest("hex");
			// A file that moved while it was read is digested again on the next start, never cached here.
			if (settled && (await identityOf(file, now())).key === key) {
				fresh.set(key, digest);
				changed = true;
			}
			return digest;
		},
		async save() {
			if (!changed) return;
			const entries = [...fresh, ...[...known].filter(([key]) => !fresh.has(key))]
				.slice(0, MAX_ENTRIES)
				.map(([key, digest]) => ({ key, digest }));
			try {
				await mkdir(dirname(path), { recursive: true, mode: 0o700 });
				await writeJsonAtomic(path, { schema: SCHEMA, entries });
			} catch {
				// Only the next start's speed depends on it.
			}
		},
	};
}
