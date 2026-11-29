import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { ResidentStringStore } from "../../src/core/session-resident-store.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

describe("SessionManager materialized-view cache", () => {
	let materializeSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		materializeSpy = vi.spyOn(ResidentStringStore.prototype, "materialize");
	});

	afterEach(() => {
		materializeSpy.mockRestore();
	});

	describe("getEntries()", () => {
		it("repeat reads without mutation perform zero extra materialize calls", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));

			const first = await session.getEntries();
			expect(first).toHaveLength(2);
			materializeSpy.mockClear();

			const second = await session.getEntries();
			expect(second).toHaveLength(2);
			expect(second[0].id).toBe(first[0].id);
			expect(materializeSpy).not.toHaveBeenCalled();
		});

		it("append invalidates the cache", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			await session.getEntries();
			materializeSpy.mockClear();

			session.appendMessage(assistantMsg("hi"));
			await session.getEntries();
			expect(materializeSpy.mock.calls.length).toBeGreaterThan(0);
		});

		it("setSessionFile invalidates the cache", async () => {
			const dir = mkdtempSync(join(tmpdir(), "sm-materialize-cache-"));
			try {
				const session = SessionManager.create(dir, dir);
				session.appendMessage(userMsg("hello"));
				session.appendMessage(assistantMsg("hi"));
				const file = session.getSessionFile()!;

				await session.getEntries();
				materializeSpy.mockClear();
				await session.getEntries();
				expect(materializeSpy).not.toHaveBeenCalled();

				session.setSessionFile(file);
				await session.getEntries();
				expect(materializeSpy.mock.calls.length).toBeGreaterThan(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("newSession invalidates the cache", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			await session.getEntries();
			materializeSpy.mockClear();

			session.newSession();
			expect(await session.getEntries()).toHaveLength(0);
			session.appendMessage(userMsg("fresh"));
			await session.getEntries();
			expect(materializeSpy.mock.calls.length).toBeGreaterThan(0);
		});
	});

	describe("getBranch()", () => {
		it("repeat no-arg reads without mutation perform zero extra materialize calls", async () => {
			const session = SessionManager.inMemory();
			session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));

			const first = await session.getBranch();
			expect(first).toHaveLength(2);
			materializeSpy.mockClear();

			const second = await session.getBranch();
			expect(second).toHaveLength(2);
			expect(materializeSpy).not.toHaveBeenCalled();
		});

		it("branch() invalidates the no-arg cache", async () => {
			const session = SessionManager.inMemory();
			const id1 = session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));

			await session.getBranch();
			materializeSpy.mockClear();

			session.branch(id1);
			const branch = await session.getBranch();
			expect(branch.map((entry) => entry.id)).toEqual([id1]);
			const answerId = session.appendMessage(assistantMsg("a different answer"));
			expect((await session.getBranch()).map((entry) => entry.id)).toEqual([id1, answerId]);
		});

		it("explicit fromId bypasses the cache", async () => {
			const session = SessionManager.inMemory();
			const id1 = session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("hi"));

			const leafBranch = await session.getBranch();
			expect(leafBranch).toHaveLength(2);
			expect((await session.getBranch(id1)).map((entry) => entry.id)).toEqual([id1]);
			expect(await session.getBranch()).toBe(leafBranch);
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
