import { type Context, createModels, fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { AgentHarness, type AgentLane } from "../../src/harness/agent-harness.ts";
import { DEFAULT_COMPACTION_SETTINGS, SUMMARIZATION_SYSTEM_PROMPT } from "../../src/harness/compaction/compaction.ts";
import { BACKGROUND_CONTEXT } from "../../src/harness/context.ts";
import { buildSessionContext } from "../../src/harness/session/context.ts";
import { MemoryStorage } from "../../src/harness/session/memory.ts";
import { StorageBackedSession } from "../../src/harness/session/session.ts";
import type { Session } from "../../src/harness/session/types.ts";

// senpi#8307: the harness's own compaction keeps the session's first user message (the brief) verbatim, exactly
// once, in every later request, however far outside the kept window it lies.
const BRIEF = "Task brief: trace the live frame owner and report file:line evidence for every claim.";
const OVERFLOW = "prompt is too long: 250000 tokens > 200000 maximum";
const SUMMARY_PROMPT_JSON = JSON.stringify(SUMMARIZATION_SYSTEM_PROMPT).slice(1, -1);
const sessions: Session[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.close(BACKGROUND_CONTEXT);
});

/** A model that summarizes compaction requests, records every other request, and overflows when asked to. */
function scriptedModel(faux: ReturnType<typeof fauxProvider>) {
	const requests: Context[] = [];
	const script = { overflowNext: false };
	const respond = (context: Context) => {
		const summarizing = context.messages.some(
			(message) => message.role === "system" && JSON.stringify(message.content).includes(SUMMARY_PROMPT_JSON),
		);
		if (summarizing) return fauxAssistantMessage("summary");
		requests.push(context);
		if (!script.overflowNext) return fauxAssistantMessage("answer");
		script.overflowNext = false;
		return fauxAssistantMessage("", { stopReason: "error", errorMessage: OVERFLOW });
	};
	faux.setResponses(Array.from({ length: 20 }, () => respond));
	return { requests, script };
}

async function harnessLane(): Promise<{ lane: AgentLane; faux: ReturnType<typeof fauxProvider> }> {
	const session = new StorageBackedSession(
		{ id: `senpi-8307-${sessions.length}`, createdAt: 1, storageVersion: 1 },
		new MemoryStorage(),
	);
	sessions.push(session);
	const faux = fauxProvider({
		models: [
			{ id: "faux-8307", contextWindow: 128_000, maxTokens: 100 },
			{ id: "faux-8307-small", contextWindow: 1000, maxTokens: 100 },
		],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	const { harness } = await AgentHarness.create(
		{
			session,
			models,
			model: faux.getModel(),
			compaction: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1, reserveTokens: 0 },
		},
		BACKGROUND_CONTEXT,
	);
	return { lane: await harness.lane("main", BACKGROUND_CONTEXT), faux };
}

function briefCopies(messages: readonly Message[], brief = BRIEF): Message[] {
	return messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(brief));
}

describe("senpi#8307: packages/agent compaction keeps the session's first user message", () => {
	it("re-sends the brief verbatim exactly once after repeated manual and overflow compactions", async () => {
		// Given: a brief followed by later turns, with a kept window too small to reach the brief.
		const { lane, faux } = await harnessLane();
		const { requests, script } = scriptedModel(faux);
		await lane.prompt(BRIEF, undefined, BACKGROUND_CONTEXT);
		await lane.prompt("wake: check the workspace", undefined, BACKGROUND_CONTEXT);

		// When: the lane compacts, keeps working, then overflows and compacts again before its retry.
		expect(await lane.compact(undefined, BACKGROUND_CONTEXT)).toMatchObject({
			ok: true,
			value: { compaction: { status: "completed" } },
		});
		await lane.prompt("steer: fix your black screen", undefined, BACKGROUND_CONTEXT);
		script.overflowNext = true;
		await lane.prompt("recall: those memories align", undefined, BACKGROUND_CONTEXT);

		// Then: every request after the first compaction, the overflow retry included, carries the brief once, verbatim.
		const compactions = (await lane.findEntries(undefined, BACKGROUND_CONTEXT)).filter(
			(entry) => entry.type === "compaction",
		);
		expect(compactions).toHaveLength(2);
		const afterCompaction = requests.slice(2);
		expect(afterCompaction).toHaveLength(3);
		for (const request of afterCompaction) {
			expect(briefCopies(request.messages)).toEqual([
				expect.objectContaining({ role: "user", content: [{ type: "text", text: BRIEF }] }),
			]);
		}
	});

	it("keeps an oversized brief intact and refuses the overflow retry before another model call", async () => {
		// Given: a brief that fit the first model, history after it, and a switch to a model the brief alone overflows.
		const oversizedBrief = "x".repeat(5000);
		const { lane, faux } = await harnessLane();
		const { requests, script } = scriptedModel(faux);
		await lane.prompt(oversizedBrief, undefined, BACKGROUND_CONTEXT);
		await lane.prompt("wake: check the workspace", undefined, BACKGROUND_CONTEXT);
		await lane.setModel({ provider: faux.getModel().provider, modelId: "faux-8307-small" }, BACKGROUND_CONTEXT);

		// When: the next request overflows the smaller window and asks for recovery.
		script.overflowNext = true;
		const result = await lane.prompt("next request", undefined, BACKGROUND_CONTEXT);

		// Then: the run fails without a retry, and every request and the lane's context keep the whole brief once.
		expect(result).toMatchObject({ ok: true, value: { kind: "run", status: "failed" } });
		expect(requests).toHaveLength(3);
		const entries = await lane.findEntries({ order: "oldestFirst" }, BACKGROUND_CONTEXT);
		for (const messages of [
			...requests.map((request) => request.messages),
			(await buildSessionContext(entries, undefined, BACKGROUND_CONTEXT)) as Message[],
		]) {
			expect(briefCopies(messages, oversizedBrief)).toHaveLength(1);
		}
	});
});
