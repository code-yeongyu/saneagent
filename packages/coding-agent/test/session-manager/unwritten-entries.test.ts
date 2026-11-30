import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";

// senpi#3968: the RPC state projection reads an unwritten session's history synchronously, inside ordered output frames.
describe("SessionManager.getUnwrittenEntries", () => {
	let dir: string;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "unwritten-")));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("answers a new session's whole history before its file is written, and undefined once it is", async () => {
		const manager = SessionManager.create(dir, dir);
		try {
			// Setup entries wait in memory until the first conversation message writes the file (#10000).
			const levelId = manager.appendThinkingLevelChange("high");
			const nameId = manager.appendSessionInfo("unwritten");

			const unwritten = manager.getUnwrittenEntries();
			expect(unwritten?.map((entry) => entry.id)).toEqual([levelId, nameId]);
			expect(unwritten).toEqual(await manager.getEntries());

			manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
			expect(manager.isTranscriptFlushed()).toBe(true);
			expect(manager.getUnwrittenEntries()).toBeUndefined();
		} finally {
			manager.dispose();
		}
	});
});
