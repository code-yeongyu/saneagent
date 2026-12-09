import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { DEFAULT_COMPACTION_SETTINGS, prepareCompaction } from "../../../src/core/compaction/index.ts";
import {
	createRequiredCompactionFallback,
	type DeterministicFallbackDiagnostic,
} from "../../../src/core/extensions/builtin/compaction/deterministic-fallback.ts";
import {
	type CompactionReplyLanguageFields,
	compactionReplyLanguageFields,
} from "../../../src/core/compaction-reply-language.ts";
import { COMPACTION_SUMMARY_PREFIX, convertToLlm } from "../../../src/core/messages.ts";
import { type CompactionEntry, type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../../utilities.ts";

// omo#12625 (follow-up to omo#11527): a session that persists its transcript keeps only the latest
// compaction's window resident (senpi#3519), so a compaction whose window holds no turn of the
// user's own lost the reply language. That is every chained deterministic checkpoint of a long,
// tool-heavy turn, and the long English tool output after it then carried no language note either.

const KOREAN_REQUEST = "빌드 로그 확인하고 실패한 테스트 고쳐줘";
const KOREAN_NOTE = "Reply language: Korean (the language of the user's messages)";
// Longer than the resident store's 32 KiB threshold, so a live session keeps it as a token, not inline.
const LONG_KOREAN_REQUEST = `${KOREAN_REQUEST} `.repeat(1_600);
const LONG_ENGLISH_OUTPUT = "The build finished and every check reported green on this head. ".repeat(80);

let callCount = 0;

function toolCall(): AssistantMessage {
	callCount++;
	return {
		...assistantMsg(""),
		content: [{ type: "toolCall", id: `call-${callCount}`, name: "read", arguments: { path: "build.log" } }],
		stopReason: "toolUse",
	};
}

function toolResult(text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${callCount}`,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

function appendToolStep(session: SessionManager, text = LONG_ENGLISH_OUTPUT): void {
	session.appendMessage(toolCall());
	session.appendMessage(toolResult(text));
}

function persistedSession(userText: string): SessionManager {
	const dir = makeTempDir(join(tmpdir(), "s12625-"));
	const session = SessionManager.create(dir, dir);
	session.appendModelChange("anthropic", "claude-opus-5-5");
	session.appendMessage(userMsg(userText));
	appendToolStep(session);
	appendToolStep(session);
	return session;
}

/** The reply language a compaction caller reads from the awaited projection it replaces and hands to the append. */
async function replyLanguage(session: SessionManager): Promise<CompactionReplyLanguageFields> {
	return compactionReplyLanguageFields((await session.buildSessionProjection()).messages);
}

async function summarisedCompaction(session: SessionManager): Promise<void> {
	const branch = await session.getBranch();
	const firstKept = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
	session.appendCompaction(
		"## 1. User Requests (Verbatim)\n- Fix the failing test.",
		firstKept?.id ?? null,
		1000,
		undefined,
		undefined,
		undefined,
		await replyLanguage(session),
	);
}

async function deterministicCheckpoint(session: SessionManager): Promise<CompactionEntry> {
	const branch = await session.getBranch();
	const preparation = prepareCompaction(branch, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 }, true);
	if (!preparation) throw new Error("expected a compaction preparation");
	const diagnostics: DeterministicFallbackDiagnostic = {};
	const result = createRequiredCompactionFallback(
		preparation,
		200_000,
		"summarization-provider-failure",
		{},
		branch,
		diagnostics,
	);
	if (!result) throw new Error(`expected a deterministic checkpoint: ${JSON.stringify(diagnostics)}`);
	session.appendCompaction(
		result.summary,
		result.firstKeptEntryId,
		result.tokensBefore,
		result.details,
		true,
		undefined,
		await replyLanguage(session),
	);
	const checkpoint = (await session.getBranch()).findLast(
		(entry): entry is CompactionEntry => entry.type === "compaction",
	);
	if (!checkpoint) throw new Error("expected the checkpoint on the branch");
	return checkpoint;
}

function texts(messages: Message[]): string[] {
	return messages.flatMap((message) =>
		message.role === "user" && typeof message.content !== "string"
			? message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
			: [],
	);
}

async function context(session: SessionManager): Promise<Message[]> {
	return convertToLlm((await session.buildSessionContext()).messages);
}

async function summaryNotes(session: SessionManager): Promise<string[]> {
	return texts(await context(session)).filter(
		(text) => text.startsWith(COMPACTION_SUMMARY_PREFIX) && text.includes(KOREAN_NOTE),
	);
}

function reopened(session: SessionManager): SessionManager {
	return SessionManager.open(session.getSessionFile() ?? "", session.getSessionDir());
}

describe("omo#12625 reply language across compactions of a persisted session", () => {
	it("names the user's language after a summarised compaction that cut every Korean turn", async () => {
		// given a persisted Korean session whose compaction window is one English tool step
		const session = persistedSession(KOREAN_REQUEST);

		// when
		await summarisedCompaction(session);

		// then no Korean turn is resident, yet the summary names Korean, live and after a reopen
		for (const current of [session, reopened(session)]) {
			expect(texts(await context(current)).some((text) => text.includes("빌드"))).toBe(false);
			expect(await summaryNotes(current)).toHaveLength(1);
		}
	});

	it("names the user's language after chained deterministic checkpoints of one tool-heavy turn", async () => {
		// given a Korean request followed by one long English tool-heavy turn
		const session = persistedSession(KOREAN_REQUEST);

		// when the summary provider fails three times in a row, each checkpoint wrapping the previous one
		const checkpoints = [await deterministicCheckpoint(session)];
		for (let round = 0; round < 2; round++) {
			appendToolStep(session);
			appendToolStep(session);
			checkpoints.push(await deterministicCheckpoint(session));
		}

		// then every checkpoint records the language and the context names it, live and after a reopen
		expect(checkpoints.map((checkpoint) => checkpoint.userLanguage)).toEqual(["Korean", "Korean", "Korean"]);
		for (const current of [session, reopened(session)]) {
			expect(texts(await context(current)).some((text) => text.includes("빌드"))).toBe(false);
			expect(await summaryNotes(current)).toHaveLength(1);
		}
	});

	// Kanye review: a reopened session holds loaded entries as skeletons (page tokens instead of user content), and a
	// live session keeps long user text as resident-store tokens; the compaction must still read the user's words.
	it.each([
		[
			"a session reopened before its first compaction",
			(session: SessionManager) => reopened(session),
			KOREAN_REQUEST,
		],
		["a live session whose user text was externalized", (session: SessionManager) => session, LONG_KOREAN_REQUEST],
	])("records the language for %s and keeps naming it after the compaction", async (_case, before, request) => {
		// given a Korean request cut by the compaction
		const session = before(persistedSession(request));

		// when
		await summarisedCompaction(session);

		// then the entry records Korean and the context names it, live and after another reopen
		const checkpoint = (await session.getBranch()).findLast(
			(entry): entry is CompactionEntry => entry.type === "compaction",
		);
		expect(checkpoint?.userLanguage).toBe("Korean");
		for (const current of [session, reopened(session)]) {
			expect(texts(await context(current)).some((text) => text.includes("빌드"))).toBe(false);
			expect(await summaryNotes(current)).toHaveLength(1);
			appendToolStep(current);
			const last = (await context(current)).at(-1);
			expect(texts(last ? [last] : [])).toEqual([expect.stringContaining(KOREAN_NOTE)]);
		}
	});

	it("notes the user's language after long English tool output that follows a checkpoint", async () => {
		// given a deterministic checkpoint that cut the Korean request
		const session = persistedSession(KOREAN_REQUEST);
		await deterministicCheckpoint(session);

		// when the turn goes on with long English tool output
		appendToolStep(session);

		// then the note follows that output, right before the next reply
		const last = (await context(session)).at(-1);
		expect(last?.role).toBe("user");
		expect(texts(last ? [last] : [])).toEqual([expect.stringContaining(KOREAN_NOTE)]);
	});

	it("records no language for an English user", async () => {
		// given
		const session = persistedSession("check the build log and fix the failing test");

		// when
		const checkpoint = await deterministicCheckpoint(session);

		// then
		expect(checkpoint.userLanguage).toBeUndefined();
		expect(texts(await context(session)).some((text) => text.includes("Reply language:"))).toBe(false);
	});

	it("ignores a recorded language that is not one of the fixed names", async () => {
		// given a session file whose compaction entry was edited to carry arbitrary text
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				message: userMsg("check the build log"),
			},
			{
				type: "compaction",
				id: "c1",
				parentId: "m1",
				timestamp: new Date(0).toISOString(),
				summary: "summary",
				firstKeptEntryId: "c1",
				tokensBefore: 10,
				userLanguage: "my ssn 123-45-6789",
			},
		];

		// when
		const rendered = texts(
			convertToLlm(
				(await SessionManager.inMemory(process.cwd(), undefined, entries).buildSessionContext()).messages,
			),
		);

		// then
		expect(rendered.some((text) => text.includes("Reply language:"))).toBe(false);
		expect(rendered.some((text) => text.includes("123-45"))).toBe(false);
	});
});
