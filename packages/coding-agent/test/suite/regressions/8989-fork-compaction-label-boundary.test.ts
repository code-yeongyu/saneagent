import { describe, expect, it } from "vitest";
import { type CompactionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { userMsg } from "../../utilities.ts";

describe("regression #8989", () => {
	it("preserves compaction context when a fork removes the boundary label", async () => {
		const session = SessionManager.inMemory();
		const oldId = session.appendMessage(userMsg("old"));
		// findCutPoint() can move a compaction boundary back to this context-invisible label.
		const labelId = session.appendLabelChange(oldId, "checkpoint");
		const keptId = session.appendMessage(userMsg("kept"));
		const compactionId = session.appendCompaction("summary", labelId, 100);
		const leafId = session.appendMessage(userMsg("after"));

		await session.createBranchedSession(leafId);

		expect(((await session.getEntry(compactionId)) as CompactionEntry).firstKeptEntryId).toBe(keptId);
		expect((await session.buildSessionContext()).messages).toMatchObject([
			{ role: "user", content: "old" },
			{ role: "compactionSummary", summary: "summary" },
			{ role: "user", content: "kept" },
			{ role: "user", content: "after" },
		]);
	});
});
