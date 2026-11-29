/**
 * One awaited read of session entry bodies (senpi#3968, senpi#7746). The session keeps entries in their token-bearing
 * form: a loaded entry is a skeleton whose bodies are its line's page token, long strings appended since are
 * resident-store tokens. A read takes the token-bearing entries it answers with and materializes them here: every line
 * the batch needs is read through one file handle per index, in file order, each skeleton is filled from its line, and
 * resident tokens resolve as they always did. Nothing is kept once the read returns; the caller owns what it gets.
 */
import { PAGE_ID_MARK, RESIDENT_STRING_PREFIX, type ResidentStringStore } from "./session-resident-store.ts";
import { overlaySkeleton } from "./session-entry-skeleton.ts";
import { pageTokenOf, type SessionFilePages, type SessionPageFile } from "./session-file-pages.ts";
import type { FileEntry, SessionEntry } from "./session-manager.ts";
import { SessionTranscriptUnreadableError } from "./session-read-errors.ts";

export interface SessionBodySource {
	readonly residentStore: ResidentStringStore;
	/** The indexes whose tokens the read may meet, as they were when it started (a copy is taken). */
	readonly pagers: readonly SessionFilePages[];
	/** The persisted entries for `ids`, parsed from the file whole: the recovery for a string gone from the store. */
	readonly recover: (ids: ReadonlySet<string>, signal: AbortSignal) => Promise<ReadonlyMap<string, SessionEntry>>;
	/** A line parsed from the file, with what loading takes out of every entry taken out (its call keys). */
	readonly strip: (entry: FileEntry) => FileEntry;
	/** Records a materialized entry's runtime identity (its message's append position). */
	readonly bind: (entry: SessionEntry) => void;
}

/** Settles with `promise`, or rejects with the signal's reason as soon as it aborts. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** What a token-bearing entry holds: its line's page token (a loaded skeleton) and whether it holds resident tokens. */
interface EntryTokens {
	page: string | undefined;
	resident: boolean;
}

function collectTokens(value: unknown, into: EntryTokens): void {
	if (typeof value === "string") {
		if (!value.startsWith(RESIDENT_STRING_PREFIX)) return;
		if (pageTokenOf(value) !== undefined) into.page = value;
		else into.resident = true;
		return;
	}
	if (typeof value !== "object" || value === null) return;
	for (const item of Object.values(value)) collectTokens(item, into);
}

export class SessionBodyReader {
	private readonly source: SessionBodySource;
	private readonly signal: AbortSignal;
	private readonly pagers: SessionFilePages[];
	private readonly files = new Map<string, Promise<SessionPageFile>>();

	constructor(source: SessionBodySource, signal: AbortSignal) {
		this.source = source;
		this.signal = signal;
		this.pagers = [...source.pagers];
	}

	/** An index this read loaded itself (a reload of the file), whose tokens its entries may name. */
	include(pager: SessionFilePages): void {
		this.pagers.push(pager);
	}

	/** `promise`, rejected as soon as the read is aborted or its session disposed. */
	async guard<T>(promise: Promise<T>): Promise<T> {
		const value = await abortable(promise, this.signal);
		this.signal.throwIfAborted();
		return value;
	}

	/** Throws the abort reason when the read was aborted or its session disposed. */
	guardSync(): void {
		this.signal.throwIfAborted();
	}

	/** The entries with every token resolved, in order; one batch of page reads for all of them. */
	async materialize<T extends SessionEntry>(entries: readonly T[]): Promise<T[]> {
		this.signal.throwIfAborted();
		const wanted = new Map<string, Set<number>>();
		const held = entries.map((entry) => {
			const tokens: EntryTokens = { page: undefined, resident: false };
			collectTokens(entry, tokens);
			const page = tokens.page === undefined ? undefined : pageTokenOf(tokens.page);
			if (page !== undefined) wanted.set(page.pager, (wanted.get(page.pager) ?? new Set<number>()).add(page.index));
			return tokens;
		});
		const lines = await this.readPages(wanted, entries[0]?.id ?? "unknown");
		const missing = new Set<string>();
		// An entry without any token is returned as loaded, never copied: a copy would drop what JSON cannot carry
		// (a v1 array line's migration ids) and costs a walk of the whole entry.
		const materialized = entries.map((entry, index) => {
			const tokens = held[index];
			if (tokens === undefined || (tokens.page === undefined && !tokens.resident)) return entry;
			const line = tokens.page === undefined ? undefined : lines.get(tokens.page);
			if (tokens.page !== undefined && line === undefined) {
				missing.add(entry.id);
				return entry;
			}
			const filled =
				tokens.page === undefined || line === undefined
					? entry
					: overlaySkeleton(entry, this.source.strip(line), tokens.page);
			if (!tokens.resident) return filled;
			return this.source.residentStore.materialize(filled, () => {
				missing.add(entry.id);
				return undefined;
			});
		});
		const recovered =
			missing.size > 0 ? await abortable(this.source.recover(missing, this.signal), this.signal) : undefined;
		this.signal.throwIfAborted();
		return materialized.map((entry) => {
			const resolved = recovered?.get(entry.id) ?? entry;
			if (missing.has(entry.id) && !recovered?.has(entry.id)) throw new SessionTranscriptUnreadableError(entry.id);
			const result = resolved as T;
			this.source.bind(result);
			return result;
		});
	}

	async close(): Promise<void> {
		const files = [...this.files.values()];
		this.files.clear();
		await Promise.all(files.map((file) => file.then((opened) => opened.close()).catch(() => undefined)));
	}

	private async readPages(wanted: ReadonlyMap<string, Set<number>>, firstId: string): Promise<Map<string, FileEntry>> {
		const lines = new Map<string, FileEntry>();
		for (const [key, indexes] of wanted) {
			const pager = this.pagers.find((candidate) => candidate.key === key);
			if (pager === undefined) throw new SessionTranscriptUnreadableError(firstId);
			this.signal.throwIfAborted();
			const file = await abortable(this.fileOf(pager, firstId), this.signal);
			const read = await abortable(file.read([...indexes]), this.signal);
			for (const [index, line] of read) lines.set(`${RESIDENT_STRING_PREFIX}${PAGE_ID_MARK}${key}.${index}`, line);
		}
		return lines;
	}

	private fileOf(pager: SessionFilePages, entryId: string): Promise<SessionPageFile> {
		let file = this.files.get(pager.key);
		if (file === undefined) {
			file = pager.open().catch((error: unknown) => {
				throw new SessionTranscriptUnreadableError(entryId, error);
			});
			this.files.set(pager.key, file);
		}
		return file;
	}
}
