/**
 * One awaited read of session entry bodies (senpi#3968). The session keeps entries in their content-free form: a loaded
 * entry is a skeleton naming its line in the file (senpi#7775), and long strings appended since are resident-store
 * tokens. A read takes the entries it answers with and materializes them here: every skeleton of the batch is filled
 * from its line, read through one file handle per index in file order, and resident tokens resolve as they always did.
 * Nothing is kept once the read returns; the caller owns what it gets.
 */
import { RESIDENT_STRING_PREFIX, type ResidentStringStore } from "./session-resident-store.ts";
import { overlaySkeleton, skeletonLine } from "./session-entry-skeleton.ts";
import type { SessionFilePages, SessionPageFile } from "./session-file-pages.ts";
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

/** Whether `value` holds a resident-store token, which `materialize` resolves into a copy. */
function holdsToken(value: unknown): boolean {
	if (typeof value === "string") return value.startsWith(RESIDENT_STRING_PREFIX);
	if (typeof value !== "object" || value === null) return false;
	for (const item of Object.values(value)) if (holdsToken(item)) return true;
	return false;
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

	/** The entries with every token resolved, in order; one batch of line reads per index for all of them. */
	async materialize<T extends SessionEntry>(entries: readonly T[]): Promise<T[]> {
		this.signal.throwIfAborted();
		const skeletonLines = await this.readSkeletonLines(entries);
		const missing = new Set<string>();
		// An entry without any token is returned as loaded, never copied: a copy would drop what JSON cannot carry
		// (a v1 array line's migration ids) and costs a walk of the whole entry.
		const materialized = entries.map((entry) => {
			const skeleton = skeletonLines.get(entry);
			if (skeleton !== undefined) return this.source.strip(overlaySkeleton(entry, skeleton.line, skeleton.token));
			if (!holdsToken(entry)) return entry;
			return this.source.residentStore.materialize(entry, () => {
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

	/** The lines of the skeletons among `entries`, read in one batch per index. */
	private async readSkeletonLines(
		entries: readonly SessionEntry[],
	): Promise<Map<SessionEntry, { readonly line: FileEntry; readonly token: string }>> {
		const skeletons = new Map<SessionEntry, { readonly token: string; readonly index: number }>();
		const wanted = new Map<string, Map<number, string>>();
		for (const entry of entries) {
			const line = skeletonLine(entry);
			if (line === undefined) continue;
			skeletons.set(entry, line);
			const lines = wanted.get(line.token) ?? new Map<number, string>();
			wanted.set(line.token, lines.set(line.index, entry.id));
		}
		const read = new Map<string, Map<number, FileEntry>>();
		for (const [token, lines] of wanted) {
			const [firstId = "unknown"] = lines.values();
			const pager = this.pagers.find((candidate) => candidate.token === token);
			if (pager === undefined) throw new SessionTranscriptUnreadableError(firstId);
			const file = await abortable(this.fileOf(pager, firstId), this.signal);
			read.set(token, await abortable(file.readLines(lines), this.signal));
		}
		const found = new Map<SessionEntry, { readonly line: FileEntry; readonly token: string }>();
		for (const [entry, skeleton] of skeletons) {
			const line = read.get(skeleton.token)?.get(skeleton.index);
			if (line === undefined) throw new SessionTranscriptUnreadableError(entry.id);
			found.set(entry, { line, token: skeleton.token });
		}
		return found;
	}

	async close(): Promise<void> {
		const files = [...this.files.values()];
		this.files.clear();
		await Promise.all(files.map((file) => file.then((opened) => opened.close()).catch(() => undefined)));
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
