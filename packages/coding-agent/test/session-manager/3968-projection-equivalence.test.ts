import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildSessionContext,
	buildSessionProjection,
	type SessionEntry,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { RESIDENT_STRING_PREFIX } from "../../src/core/session-resident-store.ts";
import { assistantMsg, userMsg } from "../utilities.ts";
import { longestString, residentMirror } from "./3968-fixtures.ts";

// senpi#3968: a reopened session projects its context from bodies read back from the file. The projection a read
// returns must equal projecting the materialized branch, over paged message, tool-result, compaction-summary and
// branch-summary bodies; and the structure-only projection the session's synchronous readers use must have the same
// shape (entries, message counts, roles), its paged strings being tokens.
const body = (label: string) => `${label}: ${"body text ".repeat(300)}`;

function writePagedSession(dir: string): string {
	const session = SessionManager.create(dir, dir);
	session.appendMessage(userMsg(body("first question")));
	const fork = session.appendMessage(assistantMsg(body("first answer")));
	session.appendMessage(userMsg(body("abandoned question")));
	session.branchWithSummary(fork, body("branch summary"));
	const kept = session.appendMessage(userMsg(body("kept question")));
	session.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: body("tool result") }],
		isError: false,
		timestamp: 1,
	});
	session.appendMessage(assistantMsg(body("kept answer")));
	session.appendCompaction(body("compaction summary"), kept, 1000);
	session.appendMessage(userMsg(body("after compaction")));
	session.appendMessage(assistantMsg(body("answer after compaction")));
	const file = session.getSessionFile();
	session.dispose();
	if (file === undefined) throw new Error("expected a session file");
	return file;
}

const shape = (entries: readonly { sourceEntry: SessionEntry; messages: readonly { role: string }[] }[]) =>
	entries.map((entry) => ({ id: entry.sourceEntry.id, roles: entry.messages.map((message) => message.role) }));

describe("senpi#3968 projection over paged bodies", () => {
	let dir: string;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "s3968-projection-")));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("equals projecting the materialized branch, and its structure matches the token-bearing projection", async () => {
		const manager = SessionManager.open(writePagedSession(dir), dir);
		try {
			expect(longestString(residentMirror(manager))).toBeLessThan(1024);
			const leafId = manager.getLeafId();
			const branch = await manager.getBranch();

			const read = await manager.buildSessionProjection();
			expect(read).toEqual(buildSessionProjection(branch, leafId));
			expect(await manager.buildSessionContext()).toEqual(buildSessionContext(branch, leafId));
			expect(JSON.stringify(read)).not.toContain(RESIDENT_STRING_PREFIX.slice(1));
			for (const label of ["compaction summary", "tool result", "kept question", "after compaction"]) {
				expect(JSON.stringify(read.messages)).toContain(body(label));
			}

			const structural = buildSessionProjection(manager.getBranchStructure(), leafId);
			expect(shape(structural.entries)).toEqual(shape(read.entries));
			expect(structural.thinkingLevel).toBe(read.thinkingLevel);
			expect(structural.model).toEqual(read.model);
		} finally {
			manager.dispose();
		}
	});

	it("projects a branch summary's paged body when the leaf is on its branch", async () => {
		const manager = SessionManager.open(writePagedSession(dir), dir);
		try {
			const summary = (await manager.getEntries()).find((entry) => entry.type === "branch_summary");
			if (summary === undefined) throw new Error("expected a branch summary");
			manager.branch(summary.id);
			const branch = await manager.getBranch();

			const read = await manager.buildSessionProjection();

			expect(read).toEqual(buildSessionProjection(branch, summary.id));
			expect(JSON.stringify(read.messages)).toContain(body("branch summary"));
			expect(shape(buildSessionProjection(manager.getBranchStructure(), summary.id).entries)).toEqual(
				shape(read.entries),
			);
		} finally {
			manager.dispose();
		}
	});
});
