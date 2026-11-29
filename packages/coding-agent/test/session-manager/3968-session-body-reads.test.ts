import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionPageReader } from "../../src/core/session-page-reader.ts";
import {
	SessionDisposedError,
	type SessionEntry,
	SessionManager,
	SessionTranscriptUnreadableError,
} from "../../src/core/session-manager.ts";
import { ESCAPED_TURNS, escaped, longestString, residentMirror, writeEscapedSession } from "./3968-fixtures.ts";

// senpi#3968: the async read contract over a reopened session whose bodies stay in its file.
const PAGE_MIN_CHARS = 1024;

function bodyOf(entry: SessionEntry): string {
	if (entry.type !== "message" || entry.message.role !== "toolResult") return "";
	const part = entry.message.content[0];
	return part?.type === "text" ? part.text : "";
}

function liveReaders(manager: SessionManager): number {
	return (manager as unknown as { liveReaders: Set<unknown> }).liveReaders.size;
}

describe("senpi#3968 async session body reads", () => {
	let dir: string;
	let manager: SessionManager | undefined;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "s3968-reads-")));
	});

	afterEach(() => {
		manager?.dispose();
		manager = undefined;
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("entries() reads each entry's pages as the iterator reaches it and keeps nothing after the pass", async () => {
		manager = SessionManager.open(writeEscapedSession(dir));
		const reads = vi.spyOn(SessionPageReader.prototype, "readLines");
		const iterator = manager.entries();

		expect(reads).not.toHaveBeenCalled();
		const readsAhead: number[] = [];
		const bodies: string[] = [];
		for await (const entry of iterator) {
			// Reads in step: never more line reads than entries the iterator has yielded.
			readsAhead.push(reads.mock.calls.length - (readsAhead.length + 1));
			const body = bodyOf(entry);
			if (body !== "") bodies.push(body);
		}

		expect(Math.max(...readsAhead)).toBeLessThanOrEqual(0);
		expect(reads.mock.calls.length).toBeGreaterThanOrEqual(ESCAPED_TURNS);
		expect(bodies).toEqual(Array.from({ length: ESCAPED_TURNS }, (_, turn) => escaped(turn)));
		expect(liveReaders(manager)).toBe(0);
		expect(longestString(residentMirror(manager))).toBeLessThan(PAGE_MIN_CHARS);
		expect(manager.getResidentStore().size().approxBytes).toBe(0);
		expect(manager.holdsMaterializedHistory()).toBe(false);
	});

	it("entries() releases its reader when the caller breaks out early", async () => {
		manager = SessionManager.open(writeEscapedSession(dir));
		for await (const entry of manager.entries()) {
			expect(bodyOf(entry)).toBe(escaped(0));
			break;
		}
		expect(liveReaders(manager)).toBe(0);
	});

	it("entries({ branch }) walks from the root to that leaf", async () => {
		manager = SessionManager.open(writeEscapedSession(dir));
		const ids = (await manager.getEntries()).map((entry) => entry.id);
		const walked: string[] = [];
		for await (const entry of manager.entries({ branch: ids[2] })) walked.push(entry.id);
		expect(walked).toEqual(ids.slice(0, 3));
	});

	it("rejects a read pending at dispose() with SessionDisposedError and closes its reader", async () => {
		manager = SessionManager.open(writeEscapedSession(dir));
		const pending = manager.getEntries();
		manager.dispose();

		await expect(pending).rejects.toBeInstanceOf(SessionDisposedError);
		await expect(pending).rejects.toMatchObject({ name: "SessionDisposedError" });
		expect(liveReaders(manager)).toBe(0);
	});

	it("rejects an iterator's next() after dispose(), and answers reads started after it", async () => {
		manager = SessionManager.open(writeEscapedSession(dir));
		const iterator = manager.entries();
		expect(bodyOf((await iterator.next()).value as SessionEntry)).toBe(escaped(0));

		manager.dispose();

		await expect(iterator.next()).rejects.toBeInstanceOf(SessionDisposedError);
		// A manager its runtime keeps (an in-memory fork) answers the reads started after the dispose.
		expect(await manager.getEntries()).toHaveLength(ESCAPED_TURNS);
	});

	it("rejects with the signal's reason when the caller aborts", async () => {
		const session = SessionManager.open(writeEscapedSession(dir));
		manager = session;
		const aborted = new AbortController();
		aborted.abort();
		await expect(session.getEntries({ signal: aborted.signal })).rejects.toMatchObject({ name: "AbortError" });

		const reason = new Error("stop reading");
		const midway = new AbortController();
		const seen: string[] = [];
		const iterate = async () => {
			for await (const entry of session.entries({ signal: midway.signal })) {
				seen.push(entry.id);
				if (seen.length === 2) midway.abort(reason);
			}
		};
		await expect(iterate()).rejects.toBe(reason);
		expect(seen).toHaveLength(2);
		expect(liveReaders(session)).toBe(0);
	});

	it("indexes a rewritten file again once and still answers", async () => {
		const file = writeEscapedSession(dir);
		manager = SessionManager.open(file);
		// Every line moves: a new entry is written right after the header.
		const [header, ...rest] = readFileSync(file, "utf8").trimEnd().split("\n");
		const inserted = JSON.stringify({
			type: "custom",
			id: "inserted",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			customType: "moved",
			data: { note: "shifts every later line" },
		});
		writeFileSync(file, `${[header, inserted, ...rest].join("\n")}\n`);
		const reindex = vi.spyOn(SessionPageReader.prototype, "lineRanges");

		const bodies = (await manager.getEntries()).map(bodyOf);

		expect(bodies).toEqual(Array.from({ length: ESCAPED_TURNS }, (_, turn) => escaped(turn)));
		expect(reindex).toHaveBeenCalledTimes(1);
	});

	it("rejects with SessionTranscriptUnreadableError naming the entry when the file lost its body", async () => {
		const file = writeEscapedSession(dir);
		manager = SessionManager.open(file);
		const lines = readFileSync(file, "utf8").trimEnd().split("\n");
		const kept = lines.slice(0, 11);
		writeFileSync(file, `${kept.join("\n")}\n`);
		const lost = (JSON.parse(lines[11] ?? "{}") as { id?: string }).id;

		const read = manager.getEntries();

		await expect(read).rejects.toBeInstanceOf(SessionTranscriptUnreadableError);
		await expect(read).rejects.toMatchObject({ name: "SessionTranscriptUnreadableError", entryId: lost });
	});
});
