/**
 * One awaited read of session entry bodies (senpi#3968). The session keeps entries in their token-bearing form: long
 * strings of a loaded file are page tokens, long strings appended since are resident-store tokens. A read takes the
 * token-bearing entries it answers with and materializes them here: every page token of the batch is read through one
 * file handle per index, in file order, and resident tokens resolve as they always did. Nothing is kept once the read
 * returns; the caller owns what it gets.
 */
import { PAGE_ID_MARK, RESIDENT_STRING_PREFIX, type ResidentStringStore } from "./session-resident-store.ts";
import { overlaySkeleton } from "./session-history-stub.ts";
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

/** Records the page tokens `value` holds; returns whether it holds any token at all (a page or a resident string). */
function collectTokens(value: unknown, into: Map<string, Set<number>>): boolean {
	if (typeof value === "string") {
		if (!value.startsWith(RESIDENT_STRING_PREFIX)) return false;
		const token = pageTokenOf(value);
		if (token !== undefined && !token.line) {
			const indexes = into.get(token.pager) ?? new Set<number>();
			indexes.add(token.index);
			into.set(token.pager, indexes);
		}
		return true;
	}
	if (typeof value !== "object" || value === null) return false;
	let tokened = false;
	for (const item of Object.values(value)) tokened = collectTokens(item, into) || tokened;
	return tokened;
}

/** The line token a history stub holds (senpi#7746), if `entry` is one. */
function lineTokenOf(entry: SessionEntry): string | undefined {
	for (const value of Object.values(entry)) {
		if (typeof value === "string" && pageTokenOf(value)?.line === true) return value;
	}
	return undefined;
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
		const stubLines = await this.readStubLines(entries);
		const wanted = new Map<string, Set<number>>();
		const tokened = new Set<SessionEntry>();
		for (const entry of entries) if (!stubLines.has(entry) && collectTokens(entry, wanted)) tokened.add(entry);
		const bodies = await this.readPages(wanted, entries[0]?.id ?? "unknown");
		const missing = new Set<string>();
		// An entry without any token is returned as loaded, never copied: a copy would drop what JSON cannot carry
		// (a v1 array line's migration ids) and costs a walk of the whole entry.
		const materialized = entries.map((entry) => {
			const stub = stubLines.get(entry);
			if (stub !== undefined) return overlaySkeleton(entry, this.source.strip(stub.line), stub.token);
			return !tokened.has(entry)
				? entry
				: this.source.residentStore.materialize(entry, (id) => {
						if (id.startsWith(PAGE_ID_MARK)) return bodies.get(`${RESIDENT_STRING_PREFIX}${id}`);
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

	/** The lines of the history stubs among `entries` (senpi#7746), read in one batch per index. */
	private async readStubLines(
		entries: readonly SessionEntry[],
	): Promise<Map<SessionEntry, { readonly line: FileEntry; readonly token: string }>> {
		const stubs = new Map<SessionEntry, { readonly pager: string; readonly index: number; readonly token: string }>();
		const wanted = new Map<string, Set<number>>();
		for (const entry of entries) {
			const token = lineTokenOf(entry);
			const parsed = token === undefined ? undefined : pageTokenOf(token);
			if (token === undefined || parsed === undefined) continue;
			stubs.set(entry, { pager: parsed.pager, index: parsed.index, token });
			wanted.set(parsed.pager, (wanted.get(parsed.pager) ?? new Set<number>()).add(parsed.index));
		}
		const lines = new Map<string, Map<number, FileEntry>>();
		for (const [key, indexes] of wanted) {
			const pager = this.pagers.find((candidate) => candidate.key === key);
			const firstId = [...stubs.entries()].find(([, stub]) => stub.pager === key)?.[0].id ?? "unknown";
			if (pager === undefined) throw new SessionTranscriptUnreadableError(firstId);
			const file = await abortable(this.fileOf(pager, firstId), this.signal);
			lines.set(key, await abortable(file.readLines([...indexes]), this.signal));
		}
		const found = new Map<SessionEntry, { readonly line: FileEntry; readonly token: string }>();
		for (const [entry, stub] of stubs) {
			const line = lines.get(stub.pager)?.get(stub.index);
			if (line === undefined) throw new SessionTranscriptUnreadableError(entry.id);
			found.set(entry, { line, token: stub.token });
		}
		return found;
	}

	async close(): Promise<void> {
		const files = [...this.files.values()];
		this.files.clear();
		await Promise.all(files.map((file) => file.then((opened) => opened.close()).catch(() => undefined)));
	}

	private async readPages(wanted: ReadonlyMap<string, Set<number>>, firstId: string): Promise<Map<string, string>> {
		const bodies = new Map<string, string>();
		for (const [key, indexes] of wanted) {
			const pager = this.pagers.find((candidate) => candidate.key === key);
			if (pager === undefined) throw new SessionTranscriptUnreadableError(firstId);
			this.signal.throwIfAborted();
			const file = await abortable(this.fileOf(pager, firstId), this.signal);
			const read = await abortable(file.read([...indexes]), this.signal);
			for (const [index, body] of read) bodies.set(`${RESIDENT_STRING_PREFIX}${PAGE_ID_MARK}${key}.${index}`, body);
		}
		return bodies;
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
