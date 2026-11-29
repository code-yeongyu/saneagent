/**
 * The content-free index of an opened session file (senpi#3968, senpi#7746). A load used to keep every entry with its
 * body for the session's lifetime, so an opened session cost the host its file's size in memory. While the file loads,
 * each entry is kept as a skeleton: its ids, types, roles, usage, custom types and other small fields stay, and every
 * body (any string longer than `MAX_RESIDENT_CHARS`, and a bulk container such as a non-assistant message's content or
 * a tool call's arguments) is replaced by one page token naming the entry's line. Memory then grows with the entry
 * count, not with the file's bytes: short-turn sessions, whose text is mostly short strings, page like long ones.
 *
 * The skeleton keeps the entry's shape where synchronous readers walk it: an assistant message keeps its content
 * blocks (a tool result appended after a restart finds its call's part by id), with their text paged. System prompts
 * (a system message and a compaction's `systemMessage`) stay whole: `appendCompaction` copies the live one
 * synchronously. An entry with nothing to page stays as it was loaded.
 *
 * Bodies come back only through `open()`: an awaited read over one file handle that parses the lines it needs and fills
 * each token from the same place in its line, so the in-memory structure stays authoritative. Appends never move an
 * earlier line; anything that does (a rewrite of the file) is caught on read: the line found at the recorded range must
 * be the same entry, or the read indexes the file again once and retries, and a body still missing then is unreadable.
 */
import { open } from "node:fs/promises";
import type { SessionEntryPager } from "./session-entry-file.ts";
import { historyStub, skeletonOf } from "./session-entry-skeleton.ts";
import { LoadFolds } from "./session-history-reduce.ts";
import type { FileEntry } from "./session-manager.ts";
import { type PagedLine, SessionPageReader } from "./session-page-reader.ts";
import { SessionTranscriptUnreadableError } from "./session-read-errors.ts";
import { PAGE_ID_MARK, RESIDENT_STRING_PREFIX } from "./session-resident-store.ts";

const PAGE_TOKEN_PREFIX = `${RESIDENT_STRING_PREFIX}${PAGE_ID_MARK}`;
let nextPagerKey = 0;

/** The pager and line index a page token names, or undefined when `text` is not a page token. */
export function pageTokenOf(text: string): { readonly pager: string; readonly index: number } | undefined {
	if (!text.startsWith(PAGE_TOKEN_PREFIX)) return undefined;
	const id = text.slice(PAGE_TOKEN_PREFIX.length);
	const dot = id.indexOf(".");
	if (dot <= 0) return undefined;
	return { pager: id.slice(0, dot), index: Number(id.slice(dot + 1)) };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export class SessionFilePages implements SessionEntryPager {
	/** Names this index in its tokens, so a token is never resolved against another load of the file. */
	readonly key = String(nextPagerKey++);
	readonly filePath: string;
	private readonly currentVersion: number;
	// The line of each loaded entry, by its token index: parallel arrays, so the index costs no object per entry.
	private readonly ids: string[] = [];
	private readonly offsets: number[] = [];
	private readonly lengths: number[] = [];
	// Only a current-version header turns paging on: an older file is migrated in memory, so its lines differ.
	private pagingOn = false;
	private readonly interned = new Map<string, string>();
	private pagedEntries = 0;
	// Each loaded entry's token, held only until the load ends: a history the load trims becomes stubs (`stub`).
	private readonly loadTokens = new Map<FileEntry, string>();
	/** The registered synchronous folds, fed each entry of a paged load with its bodies before it is paged. */
	readonly folds: LoadFolds | undefined;

	constructor(filePath: string, currentVersion: number, options: { readonly fold?: boolean } = {}) {
		this.filePath = filePath;
		this.currentVersion = currentVersion;
		this.folds = options.fold === false ? undefined : new LoadFolds();
	}

	/** How many entries the load left with bodies on disk. */
	get count(): number {
		return this.pagedEntries;
	}

	/** Whether the file's header turned paging on: the loaded entries then hold no body of their own. */
	get paging(): boolean {
		return this.pagingOn;
	}

	page(entry: FileEntry, offset: number, length: number): FileEntry {
		if (entry.type === "session") {
			this.pagingOn = (entry.version ?? 1) >= this.currentVersion;
			return entry;
		}
		// A non-object or id-less line (a v1 array, a malformed record) stays exactly as parsed.
		if (!this.pagingOn || !isObject(entry) || Array.isArray(entry) || typeof entry.id !== "string") return entry;
		this.folds?.add(entry);
		const token = `${PAGE_TOKEN_PREFIX}${this.key}.${this.ids.length}`;
		this.ids.push(entry.id);
		this.offsets.push(offset);
		this.lengths.push(length);
		// The parsed entry stays whole for whatever a fold kept of it; the resident form is a new object, the mirror's.
		const resident = skeletonOf(entry, token, this.interned);
		if (resident.paged) this.pagedEntries++;
		this.loadTokens.set(resident.entry, token);
		return resident.entry;
	}

	/** An entry of this load reduced to its history stub (`historyStub`); any other entry as it is. */
	stub<T extends FileEntry>(entry: T): T {
		const token = this.loadTokens.get(entry);
		return token === undefined ? entry : historyStub(entry, token);
	}

	/** Ends the load: its entries' tokens are no longer held beside them. */
	endLoad(): void {
		this.loadTokens.clear();
	}

	/** One read session over the file: a handle, a reused buffer, and at most one re-index. */
	async open(): Promise<SessionPageFile> {
		return new SessionPageFile(this, new SessionPageReader(await open(this.filePath, "r")));
	}

	/** The line a token index names, as recorded now (a length of 0 marks a line the file no longer holds). */
	lineAt(index: number): PagedLine | undefined {
		const id = this.ids[index];
		return id === undefined ? undefined : { id, offset: this.offsets[index] ?? 0, length: this.lengths[index] ?? 0 };
	}

	/** Records every paged line's range again; an id the file no longer holds exactly once stops resolving. */
	async reindex(reader: SessionPageReader): Promise<void> {
		const ranges = await reader.lineRanges(new Set(this.ids));
		for (const [index, id] of this.ids.entries()) {
			const [offset, length] = ranges.get(id) ?? [0, 0];
			this.offsets[index] = offset;
			this.lengths[index] = length;
		}
	}
}

/** The lines of one read, through one handle; `close()` releases it. */
export class SessionPageFile {
	private readonly pages: SessionFilePages;
	private readonly reader: SessionPageReader;
	private reindexed = false;

	constructor(pages: SessionFilePages, reader: SessionPageReader) {
		this.pages = pages;
		this.reader = reader;
	}

	/**
	 * The entries the line indexes name, parsed from the file in file order. A line that is no longer its entry makes the
	 * file be indexed again (once per read session); a line still unreadable then rejects with
	 * `SessionTranscriptUnreadableError`.
	 */
	async read(indexes: readonly number[]): Promise<Map<number, FileEntry>> {
		const wanted = [...new Set(indexes)];
		const entries = new Map<number, FileEntry>();
		let missing = await this.readInto(wanted, entries);
		if (missing.length > 0 && !this.reindexed) {
			this.reindexed = true;
			await this.pages.reindex(this.reader);
			missing = await this.readInto(missing, entries);
		}
		const lost = missing[0];
		if (lost !== undefined) throw new SessionTranscriptUnreadableError(this.pages.lineAt(lost)?.id ?? "unknown");
		return entries;
	}

	async close(): Promise<void> {
		await this.reader.close();
	}

	private async readInto(indexes: readonly number[], entries: Map<number, FileEntry>): Promise<number[]> {
		const lines = new Map<number, PagedLine>();
		for (const index of indexes) {
			const line = this.pages.lineAt(index);
			if (line !== undefined && line.length > 0) lines.set(index, line);
		}
		const read = await this.reader.readLines([...lines.values()]);
		const missing: number[] = [];
		for (const index of indexes) {
			const line = lines.get(index);
			const entry = line === undefined ? undefined : read.get(line);
			if (entry === undefined) missing.push(index);
			else entries.set(index, entry);
		}
		return missing;
	}
}
