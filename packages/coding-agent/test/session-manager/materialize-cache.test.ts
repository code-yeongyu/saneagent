import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { RESIDENT_STRING_PREFIX, ResidentStringStore } from "../../src/core/session-resident-store.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

// senpi#3968: a read keeps no materialized view between calls. An entry without a resident string is answered as the
// session holds it (no copy, no materialize call); one with a resident string is materialized for each read, and the
// session keeps only its token-bearing form.
const LARGE_TEXT = "x".repeat(64 * 1024);

function strings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (typeof value !== "object" || value === null) return [];
	return Object.values(value).flatMap(strings);
}

function heldEntries(session: SessionManager): unknown {
	return (session as unknown as { compactEntriesCache: { entries: unknown[] } | null }).compactEntriesCache?.entries;
}

describe("SessionManager reads keep no materialized view", () => {
	let materializeSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		materializeSpy = vi.spyOn(ResidentStringStore.prototype, "materialize");
	});

	afterEach(() => {
		materializeSpy.mockRestore();
	});

	describe("getEntries()", () => {
		it("answers token-free entries as held, without a materialize call, in an array that is the caller's", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));
			materializeSpy.mockClear();

			const first = await session.getEntries();
			const second = await session.getEntries();

			expect(first).toHaveLength(2);
			expect(second).not.toBe(first);
			expect(second[0]).toBe(first[0]);
			expect(materializeSpy).not.toHaveBeenCalled();
		});

		it("materializes a resident string for each read and holds only its token", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg(LARGE_TEXT));
			materializeSpy.mockClear();

			expect(JSON.stringify(await session.getEntries())).toContain(LARGE_TEXT);
			const firstReadCalls = materializeSpy.mock.calls.length;
			expect(firstReadCalls).toBeGreaterThan(0);
			expect(JSON.stringify(await session.getEntries())).toContain(LARGE_TEXT);
			expect(materializeSpy.mock.calls.length).toBeGreaterThan(firstReadCalls);

			const held = strings(heldEntries(session));
			expect(held.some((text) => text.startsWith(RESIDENT_STRING_PREFIX))).toBe(true);
			expect(held).not.toContain(LARGE_TEXT);
		});

		it("a read reflects an append made before it", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			expect(await session.getEntries()).toHaveLength(1);

			const answerId = session.appendMessage(assistantMsg("hi"));
			expect((await session.getEntries()).map((entry) => entry.id).at(-1)).toBe(answerId);
		});

		it("a read after setSessionFile answers the reloaded file", async () => {
			const dir = mkdtempSync(join(tmpdir(), "sm-materialize-cache-"));
			try {
				const session = SessionManager.create(dir, dir);
				session.appendMessage(userMsg("hello"));
				session.appendMessage(assistantMsg("hi"));
				const file = session.getSessionFile()!;
				const ids = (await session.getEntries()).map((entry) => entry.id);

				session.setSessionFile(file);
				expect((await session.getEntries()).map((entry) => entry.id)).toEqual(ids);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("a read after newSession answers the new session only", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			await session.getEntries();

			session.newSession();
			expect(await session.getEntries()).toHaveLength(0);
			const freshId = session.appendMessage(userMsg("fresh"));
			expect((await session.getEntries()).map((entry) => entry.id)).toEqual([freshId]);
		});
	});

	describe("getBranch()", () => {
		it("answers a token-free branch without a materialize call", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));
			materializeSpy.mockClear();

			expect(await session.getBranch()).toHaveLength(2);
			expect(await session.getBranch()).toHaveLength(2);
			expect(materializeSpy).not.toHaveBeenCalled();
		});

		it("follows branch() and later appends", async () => {
			const session = SessionManager.inMemory();
			const id1 = session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));
			await session.getBranch();

			session.branch(id1);
			expect((await session.getBranch()).map((entry) => entry.id)).toEqual([id1]);
			const answerId = session.appendMessage(assistantMsg("a different answer"));
			expect((await session.getBranch()).map((entry) => entry.id)).toEqual([id1, answerId]);
		});

		it("an explicit fromId walks from that entry, and each read returns the caller's own array", async () => {
			const session = SessionManager.inMemory();
			const id1 = session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));

			const leafBranch = await session.getBranch();
			expect(leafBranch).toHaveLength(2);
			expect((await session.getBranch(id1)).map((entry) => entry.id)).toEqual([id1]);
			const again = await session.getBranch();
			expect(again).not.toBe(leafBranch);
			expect(again).toEqual(leafBranch);
		});
	});

	describe("getSessionName()", () => {
		it("is O(1): repeat reads perform zero materialize calls", () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			session.appendSessionInfo("My Session");
			expect(session.getSessionName()).toBe("My Session");
			materializeSpy.mockClear();

			expect(session.getSessionName()).toBe("My Session");
			expect(materializeSpy).not.toHaveBeenCalled();
		});

		it("empty name clears the title", () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			session.appendSessionInfo("My Session");
			expect(session.getSessionName()).toBe("My Session");

			session.appendSessionInfo("");
			expect(session.getSessionName()).toBeUndefined();
		});
	});
});
