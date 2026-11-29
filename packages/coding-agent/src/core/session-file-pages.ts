/**
 * The content-free index of an opened session file (senpi#3968). A load used to keep every entry with its body for the
 * session's lifetime, so an opened session cost the host its file's size in memory. While the file loads, every string
 * of at least `SESSION_PAGE_MIN_CHARS` in an entry is replaced by a page token that names the entry's line (id and byte
 * range) and the string's place in it. The entry keeps its shape (type, ids, roles, usage, short text), so the session's
 * structural readers work on it unchanged, and memory grows with the entry count, not the content.
 *
 * Two parts stay as they are: the structural top-level fields (ids, types, labels, names) and system prompts (a system
 * message and a compaction's `systemMessage`), which are the session's live configuration that `appendCompaction` copies
 * into its new entry synchronously.
 *
 * Bodies come back only through `open()`: an awaited read over one file handle. Appends never move an earlier line;
 * anything that does (a rewrite of the file) is caught on read: the line found at the recorded range must be the same
 * entry, or the read indexes the file again once and retries, and a body still missing then is unreadable.
 */
import { open } from "node:fs/promises";
import type { SessionEntryPager } from "./session-entry-file.ts";
import { historyStub } from "./session-history-stub.ts";
import { LoadFolds } from "./session-history-reduce.ts";
import type { FileEntry } from "./session-manager.ts";
import { type JsonKey, type Page, type PagedLine, SessionPageReader, type Slice } from "./session-page-reader.ts";
import { SessionTranscriptUnreadableError } from "./session-read-errors.ts";
import { PAGE_ID_MARK, RESIDENT_STRING_PREFIX } from "./session-resident-store.ts";

/** A string this long or longer stays on disk and is read back by range when materialized. */
const SESSION_PAGE_MIN_CHARS = 1024;
const PAGE_TOKEN_PREFIX = `${RESIDENT_STRING_PREFIX}${PAGE_ID_MARK}`;
const LINE_MARK = "L";
/** Top-level fields the session reads structurally, from the token-bearing form; they are never paged. */
const STRUCTURAL_FIELDS: ReadonlySet<string> = new Set([
	"type",
	"id",
	"parentId",
	"timestamp",
	"targetId",
	"fromId",
	"firstKeptEntryId",
	"customType",
	"label",
	"name",
]);

let nextPagerKey = 0;

/**
 * The pager and index a page token names, or undefined when `text` is not a page token. A line token (`line`) names a
 * whole entry's line, which a history stub stands for (senpi#7746); any other names one paged string.
 */
export function pageTokenOf(
	text: string,
): { readonly pager: string; readonly index: number; readonly line: boolean } | undefined {
	if (!text.startsWith(PAGE_TOKEN_PREFIX)) return undefined;
	const id = text.slice(PAGE_TOKEN_PREFIX.length);
	const dot = id.indexOf(".");
	if (dot <= 0) return undefined;
	const line = id[dot + 1] === LINE_MARK;
	return { pager: id.slice(0, dot), index: Number(id.slice(dot + (line ? 2 : 1))), line };
}

/** A walk over one line's text in serialization order: the next paged string is searched from `char` on. */
interface LineCursor {
	readonly text: string;
	readonly bytes: number;
	char: number;
	byte: number;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isSystemPrompt = (entry: FileEntry, key: string, value: Record<string, unknown>): boolean =>
	key === "systemMessage" || (entry.type === "message" && key === "message" && value.role === "system");

/**
 * Finds `item`'s JSON text in the line after the cursor and returns its byte range, or undefined when it is not found
 * exactly where a value for `key` (an object key) or an array element can start; the page then reads its line whole.
 */
const locate = (cursor: LineCursor, item: string, key: string | undefined): Slice | undefined => {
	const encoded = JSON.stringify(item);
	const at = cursor.text.indexOf(encoded, cursor.char);
	if (at < 0) return undefined;
	const before = cursor.text.slice(0, at);
	const fits = key === undefined ? /[[,]$/.test(before) : before.endsWith(`${JSON.stringify(key)}:`);
	if (!fits) return undefined;
	const start = cursor.byte + Buffer.byteLength(cursor.text.slice(cursor.char, at));
	const length = Buffer.byteLength(encoded);
	cursor.char = at + encoded.length;
	cursor.byte = start + length;
	return { start, length, lineLength: cursor.bytes };
};

export class SessionFilePages implements SessionEntryPager {
	/** Names this index in its tokens, so a token is never resolved against another load of the file. */
	readonly key = String(nextPagerKey++);
	readonly filePath: string;
	private readonly currentVersion: number;
	private readonly pages: Page[] = [];
	private readonly lines = new Map<string, PagedLine>();
	// Every loaded entry's line, by line index (senpi#7746): parallel arrays, so the index costs no object per entry.
	private readonly lineIds: string[] = [];
	private readonly lineOffsets: number[] = [];
	private readonly lineLengths: number[] = [];
	// Each loaded entry's line index, held only until the load ends: a history the load trims becomes stubs (`stub`).
	private readonly loadLines = new Map<FileEntry, number>();
	// Only a current-version header turns paging on: an older file is migrated in memory, so its lines differ.
	private pagingOn = false;
	private lineParses = 0;
	/** The registered synchronous folds, fed each entry of a paged load with its bodies before it is paged. */
	readonly folds: LoadFolds | undefined;

	constructor(filePath: string, currentVersion: number, options: { readonly fold?: boolean } = {}) {
		this.filePath = filePath;
		this.currentVersion = currentVersion;
		this.folds = options.fold === false ? undefined : new LoadFolds();
	}

	get count(): number {
		return this.pages.length;
	}

	get wholeLineReads(): number {
		return this.lineParses;
	}

	/** Whether the file's header turned paging on: the loaded entries then hold no long string of their own. */
	get paging(): boolean {
		return this.pagingOn;
	}

	page(entry: FileEntry, offset: number, length: number, text?: string): FileEntry {
		if (entry.type === "session") {
			this.pagingOn = (entry.version ?? 1) >= this.currentVersion;
			return entry;
		}
		if (!this.pagingOn || !isObject(entry)) return entry;
		this.folds?.add(entry);
		const lineIndex = this.recordLine(entry, offset, length);
		const line: PagedLine = { id: entry.id, offset, length };
		const cursor = text === undefined ? undefined : { text, bytes: length, char: 0, byte: 0 };
		// Copy-on-write: the parsed entry stays whole for whatever a fold kept of it; the paged copy is the mirror's.
		const paged = this.pageObject(entry, entry, [], line, cursor);
		if (paged !== entry) this.lines.set(entry.id, line);
		if (lineIndex !== undefined) this.loadLines.set(paged, lineIndex);
		return paged;
	}

	/** An entry of this load reduced to its history stub (`historyStub`); any other entry as it is. */
	stub<T extends FileEntry>(entry: T): T {
		const index = this.loadLines.get(entry);
		return index === undefined ? entry : historyStub(entry, `${PAGE_TOKEN_PREFIX}${this.key}.${LINE_MARK}${index}`);
	}

	/** Ends the load: its entries' line indexes are no longer held beside them. */
	endLoad(): void {
		this.loadLines.clear();
	}

	/** The line a line index names, as recorded now (a length of 0 marks a line the file no longer holds). */
	lineAt(index: number): PagedLine | undefined {
		const id = this.lineIds[index];
		return id === undefined
			? undefined
			: { id, offset: this.lineOffsets[index] ?? 0, length: this.lineLengths[index] ?? 0 };
	}

	private recordLine(entry: FileEntry, offset: number, length: number): number | undefined {
		if (Array.isArray(entry) || !("id" in entry) || typeof entry.id !== "string") return undefined;
		this.lineIds.push(entry.id);
		this.lineOffsets.push(offset);
		this.lineLengths.push(length);
		return this.lineIds.length - 1;
	}

	/** One read session over the file: a handle, reused buffers, and at most one re-index. */
	async open(): Promise<SessionPageFile> {
		return new SessionPageFile(this, new SessionPageReader(await open(this.filePath, "r")));
	}

	pageAt(index: number): Page | undefined {
		return this.pages[index];
	}

	/** Records every paged line's range again; an id the file no longer holds exactly once stops resolving. */
	async reindex(reader: SessionPageReader): Promise<void> {
		const ranges = await reader.lineRanges(new Set([...this.lines.keys(), ...this.lineIds]));
		for (const [index, id] of this.lineIds.entries()) {
			const [offset, length] = ranges.get(id) ?? [0, 0];
			this.lineOffsets[index] = offset;
			this.lineLengths[index] = length;
		}
		for (const [id, line] of this.lines) {
			const range = ranges.get(id);
			if (range === undefined) {
				this.lines.delete(id);
				line.length = 0;
				continue;
			}
			[line.offset, line.length] = range;
		}
	}

	noteWholeLineReads(count: number): void {
		this.lineParses += count;
	}

	private pageString(path: readonly JsonKey[], line: PagedLine, slice: Slice | undefined): string {
		const token = `${PAGE_TOKEN_PREFIX}${this.key}.${this.pages.length}`;
		this.pages.push({ line, path, slice });
		return token;
	}

	/** `value` with every long string paged, copied along the paths that changed; the same object when none did. */
	private pageObject<T extends object>(
		entry: FileEntry,
		value: T,
		path: readonly JsonKey[],
		line: PagedLine,
		cursor: LineCursor | undefined,
	): T {
		const top = path.length === 0;
		const list = Array.isArray(value);
		let copy: Record<string, unknown> | undefined;
		for (const [key, item] of Object.entries(value)) {
			const at = list ? Number(key) : key;
			let next: unknown = item;
			if (typeof item === "string") {
				if (item.length >= SESSION_PAGE_MIN_CHARS && !(top && STRUCTURAL_FIELDS.has(key))) {
					const slice = cursor === undefined ? undefined : locate(cursor, item, list ? undefined : key);
					next = this.pageString([...path, at], line, slice);
				}
			} else if (isObject(item) && !(top && isSystemPrompt(entry, key, item))) {
				next = this.pageObject(entry, item, [...path, at], line, cursor);
			}
			if (next !== item) {
				copy ??= (list ? [...(value as unknown[])] : { ...value }) as Record<string, unknown>;
				copy[key] = next;
			}
		}
		return (copy ?? value) as T;
	}
}

/** The bodies of one read, through one handle; `close()` releases it. */
export class SessionPageFile {
	private readonly pages: SessionFilePages;
	private readonly reader: SessionPageReader;
	private reindexed = false;

	constructor(pages: SessionFilePages, reader: SessionPageReader) {
		this.pages = pages;
		this.reader = reader;
	}

	/**
	 * The strings the page indexes name, read in file order. A page whose line is no longer its entry makes the file be
	 * indexed again (once per read session); a page still unreadable then rejects with `SessionTranscriptUnreadableError`.
	 */
	async read(indexes: readonly number[]): Promise<Map<number, string>> {
		const wanted = [...new Set(indexes)].sort(
			(left, right) => (this.pages.pageAt(left)?.line.offset ?? 0) - (this.pages.pageAt(right)?.line.offset ?? 0),
		);
		const bodies = new Map<number, string>();
		let missing = await this.readInto(wanted, bodies);
		if (missing.length > 0 && !this.reindexed) {
			this.reindexed = true;
			await this.pages.reindex(this.reader);
			missing = await this.readInto(missing, bodies);
		}
		const lost = missing[0];
		if (lost !== undefined) throw new SessionTranscriptUnreadableError(this.pages.pageAt(lost)?.line.id ?? "unknown");
		return bodies;
	}

	/**
	 * The entries the line indexes name (history stubs, senpi#7746), parsed from the file in file order; re-indexes once
	 * like `read`, then rejects with `SessionTranscriptUnreadableError`.
	 */
	async readLines(indexes: readonly number[]): Promise<Map<number, FileEntry>> {
		const entries = new Map<number, FileEntry>();
		let missing = await this.readLinesInto([...new Set(indexes)], entries);
		if (missing.length > 0 && !this.reindexed) {
			this.reindexed = true;
			await this.pages.reindex(this.reader);
			missing = await this.readLinesInto(missing, entries);
		}
		const lost = missing[0];
		if (lost !== undefined) throw new SessionTranscriptUnreadableError(this.pages.lineAt(lost)?.id ?? "unknown");
		return entries;
	}

	private async readLinesInto(indexes: readonly number[], entries: Map<number, FileEntry>): Promise<number[]> {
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

	async close(): Promise<void> {
		this.pages.noteWholeLineReads(this.reader.wholeLineReads);
		this.reader.wholeLineReads = 0;
		await this.reader.close();
	}

	private async readInto(indexes: readonly number[], bodies: Map<number, string>): Promise<number[]> {
		const missing: number[] = [];
		for (const index of indexes) {
			const page = this.pages.pageAt(index);
			const text = page === undefined || page.line.length === 0 ? undefined : await this.reader.read(page);
			if (text === undefined) missing.push(index);
			else bodies.set(index, text);
		}
		return missing;
	}
}
