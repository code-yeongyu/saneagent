/**
 * The content-free index of an opened session file (senpi#3968, senpi#7775). While the file loads, every entry is
 * replaced by its skeleton (`session-entry-skeleton.ts`): the structure the session reads synchronously, with a line
 * token naming the entry's line in this index. The index keeps one byte range per line in typed arrays, so an opened
 * session costs memory per entry, never per byte of content.
 *
 * Bodies come back only through `open()`: an awaited read over one file handle, which parses the entries' lines.
 * Appends never move an earlier line; anything that does (a rewrite of the file) is caught on read: the line found at
 * the recorded range must hold the same entry, or the read indexes those lines again once and retries, and a line
 * still missing then is unreadable.
 */
import { open } from "node:fs/promises";
import type { SessionEntryPager } from "./session-entry-file.ts";
import { entrySkeleton, historyStub } from "./session-entry-skeleton.ts";
import { LoadFolds } from "./session-history-reduce.ts";
import type { FileEntry } from "./session-manager.ts";
import { type PagedLine, SessionPageReader } from "./session-page-reader.ts";
import { SessionTranscriptUnreadableError } from "./session-read-errors.ts";
import { PAGE_ID_MARK, RESIDENT_STRING_PREFIX } from "./session-resident-store.ts";

const PAGE_TOKEN_PREFIX = `${RESIDENT_STRING_PREFIX}${PAGE_ID_MARK}`;

let nextPagerKey = 0;

/**
 * How a load keeps each entry: a session's load keeps skeletons for its synchronous readers; a reload that only
 * answers a whole-history read keeps history stubs, which every such read fills from the lines anyway.
 */
type EntryForm = "skeleton" | "stub";

export class SessionFilePages implements SessionEntryPager {
	/** Names this index in its tokens, so a token is never resolved against another load of the file. */
	readonly key = String(nextPagerKey++);
	/** The token every skeleton of this load holds, and holds in place of each content string it drops. */
	readonly token = `${PAGE_TOKEN_PREFIX}${this.key}`;
	readonly filePath: string;
	private readonly currentVersion: number;
	private readonly form: EntryForm;
	// Entries a load keeps whole, with their bodies, whatever its form (a branch move's new path, senpi#7775).
	private readonly keep: ReadonlySet<string> | undefined;
	private offsets = new Float64Array(1024);
	private lengths = new Uint32Array(1024);
	private size = 0;
	// The previous loaded entry's id: the next entry's parent, in a chain, shares its string.
	private previousId: string | undefined;
	// Only a current-version header turns paging on: an older file is migrated in memory, so its lines differ.
	private pagingOn = false;
	/** The registered synchronous folds, fed each entry of a paged load with its bodies before it is reduced. */
	readonly folds: LoadFolds | undefined;

	constructor(
		filePath: string,
		currentVersion: number,
		options: { readonly fold?: boolean; readonly form?: EntryForm; readonly keep?: ReadonlySet<string> } = {},
	) {
		this.filePath = filePath;
		this.currentVersion = currentVersion;
		this.form = options.form ?? "skeleton";
		this.keep = options.keep;
		this.folds = options.fold === false ? undefined : new LoadFolds();
	}

	/** How many lines this index records. */
	get count(): number {
		return this.size;
	}

	/** Whether the file's header turned paging on: the loaded entries then hold no content of their own. */
	get paging(): boolean {
		return this.pagingOn;
	}

	page(entry: FileEntry, offset: number, length: number): FileEntry {
		if (entry.type === "session") {
			this.pagingOn = (entry.version ?? 1) >= this.currentVersion;
			return entry;
		}
		if (!this.pagingOn || typeof entry !== "object" || entry === null || typeof entry.id !== "string") return entry;
		if (this.keep?.has(entry.id)) return entry;
		this.folds?.add(entry);
		const index = this.record(offset, length);
		const parentId = this.previousId;
		this.previousId = entry.id;
		return this.form === "stub"
			? historyStub(entry, this.token, index, parentId)
			: entrySkeleton(entry, this.token, index, parentId);
	}

	/** Line `index` as recorded now, for the entry `id` (a length of 0 marks a line the file no longer holds). */
	lineAt(index: number, id: string): PagedLine | undefined {
		if (!(index >= 0 && index < this.size)) return undefined;
		return { id, offset: this.offsets[index] ?? 0, length: this.lengths[index] ?? 0 };
	}

	/** One read session over the file: a handle, a reused buffer, and at most one re-index. */
	async open(): Promise<SessionPageFile> {
		return new SessionPageFile(this, new SessionPageReader(await open(this.filePath, "r")));
	}

	/** Records the listed lines' ranges again; a line whose entry the file no longer holds exactly once stops resolving. */
	async reindex(reader: SessionPageReader, lines: ReadonlyMap<number, string>): Promise<void> {
		const ranges = await reader.lineRanges(new Set(lines.values()));
		for (const [index, id] of lines) {
			const [offset, length] = ranges.get(id) ?? [0, 0];
			this.offsets[index] = offset;
			this.lengths[index] = length;
		}
	}

	private record(offset: number, length: number): number {
		if (this.size === this.offsets.length) {
			const offsets = new Float64Array(this.size * 2);
			offsets.set(this.offsets);
			this.offsets = offsets;
			const lengths = new Uint32Array(this.size * 2);
			lengths.set(this.lengths);
			this.lengths = lengths;
		}
		this.offsets[this.size] = offset;
		this.lengths[this.size] = length;
		return this.size++;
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
	 * The entries the line indexes name (each with the id its skeleton holds), parsed from the file in file order. Lines
	 * that no longer hold their entry make the file be indexed again (once per read session); a line still unreadable
	 * then rejects with `SessionTranscriptUnreadableError`.
	 */
	async readLines(lines: ReadonlyMap<number, string>): Promise<Map<number, FileEntry>> {
		const entries = new Map<number, FileEntry>();
		let missing = await this.readLinesInto(lines, entries);
		if (missing.size > 0 && !this.reindexed) {
			this.reindexed = true;
			await this.pages.reindex(this.reader, missing);
			missing = await this.readLinesInto(missing, entries);
		}
		const [lost] = missing.values();
		if (lost !== undefined) throw new SessionTranscriptUnreadableError(lost);
		return entries;
	}

	private async readLinesInto(
		wanted: ReadonlyMap<number, string>,
		entries: Map<number, FileEntry>,
	): Promise<Map<number, string>> {
		const lines = new Map<number, PagedLine>();
		for (const [index, id] of wanted) {
			const line = this.pages.lineAt(index, id);
			if (line !== undefined && line.length > 0) lines.set(index, line);
		}
		const read = await this.reader.readLines([...lines.values()]);
		const missing = new Map<number, string>();
		for (const [index, id] of wanted) {
			const line = lines.get(index);
			const entry = line === undefined ? undefined : read.get(line);
			if (entry === undefined) missing.set(index, id);
			else entries.set(index, entry);
		}
		return missing;
	}

	async close(): Promise<void> {
		await this.reader.close();
	}
}
