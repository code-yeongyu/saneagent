import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	findCutPoint,
	prepareCompaction,
} from "../../src/core/compaction/index.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

const BRIEF = "Task brief: map the command queue publication path and cite every move.";

function briefCount(messages: readonly AgentMessage[]): number {
	return messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(BRIEF))
		.length;
}

function longSession(session: SessionManager): string {
	session.appendMessage(userMsg(BRIEF));
	session.appendMessage(assistantMsg("first answer"));
	session.appendMessage(userMsg("wake: no active task after compaction?"));
	session.appendMessage(assistantMsg("second answer"));
	const keptId = session.appendMessage(userMsg("latest request"));
	session.appendMessage(assistantMsg("latest answer"));
	return keptId;
}

describe("oh-my-openagent#9570: the compaction entry pins the session's first user message", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("pins the brief once when it lies before the kept window, and again after a repeated compaction", async () => {
		const session = SessionManager.inMemory();
		const keptId = longSession(session);

		session.appendCompaction("first summary", keptId, 100);
		expect(briefCount((await session.buildSessionContext()).messages)).toBe(1);

		session.appendMessage(userMsg("later request"));
		const laterKept = session.appendMessage(assistantMsg("later answer"));
		session.appendCompaction("second summary", laterKept, 100);
		expect(briefCount((await session.buildSessionContext()).messages)).toBe(1);
	});

	it("does not pin a brief that the kept window already holds", async () => {
		const session = SessionManager.inMemory();
		const briefId = session.appendMessage(userMsg(BRIEF));
		session.appendMessage(assistantMsg("answer"));

		const compactionId = session.appendCompaction("summary", briefId, 100);

		expect(await session.getEntry(compactionId)).not.toHaveProperty("firstUserMessage");
		expect(briefCount((await session.buildSessionContext()).messages)).toBe(1);
	});

	it("keeps the pinned brief after the session file is reopened", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omo-9570-"));
		dirs.push(dir);
		const session = SessionManager.create(dir, dir);
		const keptId = longSession(session);
		session.appendCompaction("summary", keptId, 100);

		const reopened = SessionManager.open(session.getSessionFile() ?? "", dir);
		reopened.appendMessage(userMsg("request after reopen"));
		const laterKept = reopened.appendMessage(assistantMsg("answer after reopen"));
		reopened.appendCompaction("summary after reopen", laterKept, 100);

		expect(briefCount((await reopened.buildSessionContext()).messages)).toBe(1);
		const again = SessionManager.open(session.getSessionFile() ?? "", dir);
		expect(briefCount((await again.buildSessionContext()).messages)).toBe(1);
	});

	it("charges the pinned brief against the kept-window budget", async () => {
		const session = SessionManager.inMemory();
		const brief = `${BRIEF} ${"scope ".repeat(100)}`;
		session.appendMessage(userMsg(brief));
		for (let turn = 0; turn < 6; turn++) {
			session.appendMessage(assistantMsg(`answer ${turn} `.repeat(40)));
			session.appendMessage(userMsg(`follow-up ${turn} `.repeat(40)));
		}
		const branch = await session.getBranch();
		const keepRecentTokens = 300;
		const cutAt = (budget: number) => branch[findCutPoint(branch, 0, branch.length, budget).firstKeptEntryIndex]?.id;
		const chargedCut = cutAt(keepRecentTokens - estimateTokens(userMsg(brief)));

		const preparation = prepareCompaction(branch, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens });

		expect(chargedCut).not.toBe(cutAt(keepRecentTokens));
		expect(preparation?.firstKeptEntryId).toBe(chargedCut);
	});

	it("keeps an oversized brief verbatim and shrinks the kept window to the newest turn instead", async () => {
		const session = SessionManager.inMemory();
		const oversized = `${BRIEF} ${"context ".repeat(4_000)}`;
		session.appendMessage(userMsg(oversized));
		session.appendMessage(assistantMsg("answer one"));
		session.appendMessage(userMsg("follow-up one"));
		session.appendMessage(assistantMsg("answer two"));
		const newestTurn = session.appendMessage(userMsg("follow-up two"));
		session.appendMessage(assistantMsg("answer three"));
		const keepRecentTokens = Math.floor(estimateTokens(userMsg(oversized)) / 2);

		const preparation = prepareCompaction(await session.getBranch(), {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens,
		});
		if (!preparation) throw new Error("expected a compaction preparation");
		session.appendCompaction("summary", preparation.firstKeptEntryId, preparation.tokensBefore);

		const branch = await session.getBranch();
		const keptIndex = branch.findIndex((entry) => entry.id === preparation.firstKeptEntryId);
		expect(keptIndex).toBeGreaterThanOrEqual(branch.findIndex((entry) => entry.id === newestTurn));
		const context = (await session.buildSessionContext()).messages;
		expect(
			context.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(oversized)),
		).toHaveLength(1);
	});
});
