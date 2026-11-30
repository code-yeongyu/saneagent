import { stat } from "fs/promises";
import { resolve } from "path";
import { readSessionSummary, type SessionSummary } from "./session-summary.ts";
import { forgetSessionSummaryIndexSnapshots } from "./session-summary-index.ts";
import { type FileStamp, SessionSummaryLru } from "./session-summary-lru.ts";

/**
 * Upper bound on cached session files, evicted least-recently-used rather than
 * grown with the sessions directory.
 */
const SESSION_SUMMARY_CACHE_LIMIT = 4096;

/**
 * Upper bound on retained transcript text across the whole cache.
 *
 * A cached summary's footprint is its `allMessagesText`, which grows with the
 * session, so the entry ceiling alone bounds nothing: 4096 large sessions would
 * pin gigabytes for the life of the process. 64 MiB is deliberately conservative
 * — it holds a normal user's entire sessions directory (a heavy 2 MB session
 * file yields well under 2 MB of visible text, so hundreds of them fit) while
 * capping the worst case at a fraction of a Node heap. Exceeding it evicts the
 * least recently listed sessions, which then cost one streaming re-read.
 */
const SESSION_SUMMARY_CACHE_MAX_TEXT_BYTES = 64 * 1024 * 1024;

export type CachedSessionSummary = {
	readonly summary: SessionSummary;
	readonly mtime: Date;
};

/**
 * A second cache level consulted on an in-memory miss, such as the persistent
 * per-directory summary index. `record` receives every summary served from
 * memory or streamed, so the store can persist what it lacks.
 */
export type SessionSummaryStore = {
	lookup(filePath: string, stamp: FileStamp): Promise<SessionSummary | undefined>;
	record(filePath: string, stamp: FileStamp, summary: SessionSummary): void;
};

/** Process-local summary cache, bounded by entry count and retained text bytes. */
const cache = new SessionSummaryLru({
	maxEntries: SESSION_SUMMARY_CACHE_LIMIT,
	maxTextBytes: SESSION_SUMMARY_CACHE_MAX_TEXT_BYTES,
});

let streamedSummaries = 0;

function stampsMatch(left: FileStamp, right: FileStamp): boolean {
	return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

/**
 * Exact summary of one session file, reusing the cached summary when the file's
 * size and mtime are unchanged since it was read.
 *
 * A cache hit deserializes nothing: the whole point is that listing an unchanged
 * sessions directory costs one `stat` per file. A file that cannot be stat'ed or
 * read drops its cache entry, so a truncated or replaced file is never served
 * from stale bytes. A summary too large for the cache's byte budget is returned
 * to the caller without being retained. On a miss, `store` is consulted before
 * the file is streamed.
 */
export async function readCachedSessionSummary(
	filePath: string,
	store?: SessionSummaryStore,
): Promise<CachedSessionSummary | null> {
	const key = resolve(filePath);

	let stamp: FileStamp;
	let mtime: Date;
	try {
		const stats = await stat(filePath);
		stamp = { size: stats.size, mtimeMs: stats.mtimeMs };
		mtime = stats.mtime;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		cache.drop(key);
		return null;
	}

	const cached = cache.get(key);
	if (cached && stampsMatch(cached.stamp, stamp)) {
		store?.record(filePath, stamp, cached.summary);
		return { summary: cached.summary, mtime: cached.mtime };
	}

	const stored = await store?.lookup(filePath, stamp);
	if (stored) {
		cache.retain(key, { stamp, summary: stored, mtime });
		return { summary: stored, mtime };
	}

	streamedSummaries++;
	const summary = await readSessionSummary(filePath);
	if (!summary) {
		cache.drop(key);
		return null;
	}

	cache.retain(key, { stamp, summary, mtime });
	store?.record(filePath, stamp, summary);
	return { summary, mtime };
}

/** Session files streamed since process start. Test-only seam for index-hit assertions. */
export function sessionSummaryStreamCount(): number {
	return streamedSummaries;
}

/** Drop every cached summary and index snapshot. Test-only seam for cold-read assertions. */
export function clearSessionSummaryCache(): void {
	cache.clear();
	forgetSessionSummaryIndexSnapshots();
}

/** Number of cached summaries. Test-only seam for eviction assertions. */
export function sessionSummaryCacheSize(): number {
	return cache.size;
}

/** Retained transcript bytes across the cache. Test-only seam for budget assertions. */
export function sessionSummaryCacheTextBytes(): number {
	return cache.textBytes;
}
