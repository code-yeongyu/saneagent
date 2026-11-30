/**
 * Per-file SHA-256 digests of the runtime files `runtimeBuildId` covers, remembered across host starts
 * (senpi#7810). A compiled host digests its whole executable (about 260 MB) on every start, about 350 ms
 * of a cold host start. A file whose identity is unchanged keeps its digest; any change to it reads and
 * digests it again.
 *
 * Identity is the real path, size, modification time in nanoseconds, device and inode. Replacing a
 * file in place (same path, even same size) moves its mtime or inode, so it never reuses a digest. The
 * cache is one owner-only file; one that is missing, unreadable, foreign or malformed is ignored and
 * rewritten, never trusted.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { readJsonObject, writeJsonAtomic } from "./host-state-json.ts";

const SCHEMA = 1;
/** Bounds the file: a cache entry per distinct runtime file identity, the oldest dropped past this. */
const MAX_ENTRIES = 4_096;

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

async function identityOf(file: string): Promise<string> {
	const real = await realpath(file);
	const info = await stat(real, { bigint: true });
	return JSON.stringify([
		real,
		info.size.toString(),
		info.mtimeNs.toString(),
		info.dev.toString(),
		info.ino.toString(),
	]);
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

export async function openRuntimeDigestCache(path: string): Promise<RuntimeDigestCache> {
	const known = parseEntries(await readJsonObject(path));
	const fresh = new Map<string, string>();
	let changed = false;
	return {
		async digest(file) {
			const key = await identityOf(file);
			const cached = known.get(key) ?? fresh.get(key);
			if (cached !== undefined) {
				fresh.set(key, cached);
				return cached;
			}
			const digest = createHash("sha256")
				.update(await readFile(file))
				.digest("hex");
			// A file that moved while it was read is digested again on the next start, never cached here.
			if ((await identityOf(file)) === key) {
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
