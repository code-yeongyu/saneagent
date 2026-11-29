/**
 * Reads a paged session's lines back from its file, asynchronously and through one open handle (senpi#3968,
 * senpi#7746). The session path stays free of synchronous filesystem calls (senpi#3993): a body comes back only from an
 * awaited read. Lines close together in the file are read in one call, so a whole-history read costs a few large reads,
 * not one per entry.
 */
import type { FileHandle } from "node:fs/promises";
import {
	LineByteRanges,
	parseSessionEntryLine,
	SESSION_READ_BUFFER_SIZE,
	SessionLineSplitter,
} from "./session-entry-file.ts";
import type { FileEntry } from "./session-manager.ts";

/** A line of the file: its entry id and byte range, updated when the file is indexed again. */
export interface PagedLine {
	readonly id: string;
	offset: number;
	length: number;
}

/** Lines whose gap is at most this many bytes share one read. */
const MAX_READ_GAP = 64 * 1024;
/** One read covers at most this many bytes, unless a single line is longer. */
const MAX_READ_SPAN = 4 * 1024 * 1024;

export class SessionPageReader {
	private readonly handle: FileHandle;
	private scratch = Buffer.allocUnsafe(64 * 1024);

	constructor(handle: FileHandle) {
		this.handle = handle;
	}

	/** Each line's entry as the file holds it now; a line that is no longer that entry is absent from the result. */
	async readLines(lines: readonly PagedLine[]): Promise<Map<PagedLine, FileEntry>> {
		const sorted = [...lines].sort((left, right) => left.offset - right.offset);
		const entries = new Map<PagedLine, FileEntry>();
		for (let first = 0; first < sorted.length;) {
			const start = sorted[first]?.offset ?? 0;
			let last = first;
			let end = start + (sorted[first]?.length ?? 0);
			for (let next = sorted[last + 1]; next !== undefined; next = sorted[last + 1]) {
				const nextEnd = Math.max(end, next.offset + next.length);
				if (next.offset - end > MAX_READ_GAP || nextEnd - start > MAX_READ_SPAN) break;
				end = nextEnd;
				last++;
			}
			const span = await this.readSpan(start, end - start);
			for (let index = first; index <= last; index++) {
				const line = sorted[index];
				if (line === undefined) continue;
				const entry = span === undefined ? undefined : parseLine(span, line.offset - start, line.length);
				if (entry !== undefined && entry.type !== "session" && entry.id === line.id) entries.set(line, entry);
			}
			first = last + 1;
		}
		return entries;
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
		for (let position = 0; ;) {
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

	/** `length` bytes from `position`, in the reused buffer; undefined when the file is shorter now. */
	private async readSpan(position: number, length: number): Promise<Buffer | undefined> {
		if (this.scratch.length < length) this.scratch = Buffer.allocUnsafe(Math.max(length, this.scratch.length * 2));
		const bytes = this.scratch.subarray(0, length);
		const { bytesRead } = await this.handle.read(bytes, 0, length, position);
		return bytesRead === length ? bytes : undefined;
	}
}

function parseLine(span: Buffer, start: number, length: number): FileEntry | undefined {
	return parseSessionEntryLine(span.toString("utf8", start, start + length)) ?? undefined;
}
