/**
 * Reads a paged session's bodies back from its file, asynchronously and through one open handle (senpi#3968). The
 * session path stays free of synchronous filesystem calls (senpi#3993): a body comes back only from an awaited read.
 */
import type { FileHandle } from "node:fs/promises";
import {
	LineByteRanges,
	parseSessionEntryLine,
	SESSION_READ_BUFFER_SIZE,
	SessionLineSplitter,
} from "./session-entry-file.ts";
import { decodeJsonStringBytes } from "./session-json-string-bytes.ts";
import type { FileEntry } from "./session-manager.ts";

/** A line of the file: its entry id and byte range, updated when the file is indexed again. */
export interface PagedLine {
	readonly id: string;
	offset: number;
	length: number;
}

/** Where a paged string's JSON text sits inside its line, so a read decodes those bytes alone. */
export interface Slice {
	readonly start: number;
	readonly length: number;
	/** The line's byte length at load: a line of another length is not the one indexed, and is parsed whole. */
	readonly lineLength: number;
}

export type JsonKey = string | number;

export interface Page {
	readonly line: PagedLine;
	readonly path: readonly JsonKey[];
	readonly slice: Slice | undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** One handle and two reused buffers for a whole page-in: a buffer per body left the allocator holding their total. */
export class SessionPageReader {
	private readonly handle: FileHandle;
	private scratch = Buffer.allocUnsafe(64 * 1024);
	private decoded = Buffer.allocUnsafe(64 * 1024);
	/** Pages whose own bytes could not be decoded, so their whole line was parsed. */
	wholeLineReads = 0;

	constructor(handle: FileHandle) {
		this.handle = handle;
	}

	/** The page's string as the file holds it now, or undefined when its line is no longer that entry. */
	async read(page: Page): Promise<string | undefined> {
		if (page.slice !== undefined && page.line.length === page.slice.lineLength) {
			const text = await this.readSlice(page.line, page.slice);
			if (text !== undefined) return text;
		}
		this.wholeLineReads++;
		const entry = await this.readLine(page.line);
		if (entry === undefined || entry.type === "session" || entry.id !== page.line.id) return undefined;
		let value: unknown = entry;
		for (const key of page.path) {
			if (!isObject(value)) return undefined;
			value = value[key];
		}
		return typeof value === "string" ? value : undefined;
	}

	/** Every line's id and byte range as the file holds them now, for lines whose id appears exactly once. */
	async lineRanges(wanted: ReadonlySet<string>): Promise<Map<string, readonly [number, number]>> {
		const found = new Map<string, number[]>();
		const note = (line: string, offset: number, length: number) => {
			const entry = parseSessionEntryLine(line);
			if (entry === null || entry.type === "session" || !wanted.has(entry.id)) return;
			found.set(entry.id, [...(found.get(entry.id) ?? []), offset, length]);
		};
		const splitter = new SessionLineSplitter();
		const ranges = new LineByteRanges();
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);
		for (let position = 0; ; ) {
			const { bytesRead } = await this.handle.read(buffer, 0, buffer.length, position);
			if (bytesRead === 0) break;
			position += bytesRead;
			const chunk = buffer.subarray(0, bytesRead);
			const bounds = ranges.push(chunk);
			for (const [index, line] of splitter.push(chunk).entries())
				note(line, bounds[2 * index] ?? 0, bounds[2 * index + 1] ?? 0);
		}
		const [offset, length] = ranges.finish();
		note(splitter.finish(), offset, length);
		const unique = new Map<string, readonly [number, number]>();
		for (const [id, range] of found) {
			if (range.length === 2) unique.set(id, [range[0] ?? 0, range[1] ?? 0]);
		}
		return unique;
	}

	close(): Promise<void> {
		return this.handle.close();
	}

	private async readSlice(line: PagedLine, slice: Slice): Promise<string | undefined> {
		if (this.scratch.length < slice.length)
			this.scratch = Buffer.allocUnsafe(Math.max(slice.length, this.scratch.length * 2));
		const bytes = this.scratch.subarray(0, slice.length);
		const { bytesRead } = await this.handle.read(bytes, 0, slice.length, line.offset + slice.start);
		if (bytesRead !== slice.length) return undefined;
		if (this.decoded.length < slice.length) this.decoded = Buffer.allocUnsafe(this.scratch.length);
		const direct = decodeJsonStringBytes(bytes, this.decoded);
		if (direct !== undefined) return direct;
		try {
			const value: unknown = JSON.parse(bytes.toString("utf8"));
			return typeof value === "string" ? value : undefined;
		} catch {
			return undefined;
		}
	}

	private async readLine(line: PagedLine): Promise<FileEntry | undefined> {
		const bytes = Buffer.allocUnsafe(line.length);
		const { bytesRead } = await this.handle.read(bytes, 0, line.length, line.offset);
		if (bytesRead !== line.length) return undefined;
		return parseSessionEntryLine(bytes.toString("utf8")) ?? undefined;
	}
}
