import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertResponsesMessages, fauxAssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { createHarness, type Harness } from "../suite/harness.ts";

// senpi#8307: on the OpenAI remote-compaction path the provider's compacted payload replaces the checkpoint, so
// the engine must keep the session's first user message (the brief) outside that payload: verbatim, exactly once,
// in the next request it sends.
const BRIEF = "Task brief: trace the live frame owner and report file:line evidence for every claim.";

type InputItem = Record<string, unknown>;

/** A compact endpoint that, like the real one, returns the request's user messages beside its compaction item. */
function compactEndpoint(requests: InputItem[][]) {
	return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { input: InputItem[] };
		requests.push(body.input);
		const retainedUsers = body.input
			.filter((item) => item.role === "user")
			.map((item) => ({ type: "message", role: "user", content: item.content }));
		return new Response(
			JSON.stringify({
				id: `resp_compact_${requests.length}`,
				created_at: 1_775_000_000 + requests.length,
				object: "response.compaction",
				output: [...retainedUsers, { type: "compaction", encrypted_content: `encrypted-${requests.length}` }],
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	});
}

async function remoteHarness(
	requests: InputItem[][],
	model: { contextWindow: number; maxTokens: number } = { contextWindow: 200_000, maxTokens: 16_384 },
	compaction: { keepRecentTokens: number; reserveTokens?: number } = { keepRecentTokens: 1 },
): Promise<{ harness: Harness; fetch: ReturnType<typeof compactEndpoint> }> {
	const fetch = compactEndpoint(requests);
	const harness = await createHarness({
		api: "openai-responses",
		provider: "openai",
		models: [{ id: "gpt-5.4", ...model }],
		settings: { compaction: { enabled: true, ...compaction } },
		extensionFactories: [(pi) => compactionExtension(pi, { fetch })],
	});
	await harness.session.bindExtensions({});
	return { harness, fetch };
}

/** The input of the next provider request: the live context through the context hooks and the payload hooks. */
async function nextRequestInput(harness: Harness): Promise<InputItem[]> {
	const model = harness.getModel();
	const runner = harness.getExtensionRunner();
	const messages: AgentMessage[] = await runner.emitContext([
		...harness.agent.state.messages,
		{ role: "user", content: [{ type: "text", text: "Continue." }], timestamp: Date.now() },
	]);
	const payload = {
		model: model.id,
		input: convertResponsesMessages(
			model,
			normalizeContext({ messages: convertToLlm(messages) }),
			new Set(["openai"]),
		),
	};
	const sent = (await runner.emitBeforeProviderRequest(payload)) as { input: InputItem[] };
	return sent.input;
}

function briefItems(items: readonly InputItem[], brief = BRIEF): InputItem[] {
	return items.filter((item) => JSON.stringify(item).includes(brief.slice(0, 40)));
}

function verbatimBriefItem(brief = BRIEF): InputItem {
	return { role: "user", content: [{ type: "input_text", text: brief }] };
}

describe("senpi#8307: OpenAI remote compaction keeps the session's first user message", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("re-attaches the brief verbatim, exactly once, outside the compacted payload across repeated compactions", async () => {
		// Given: a brief followed by later turns, compacted remotely with a kept window too small to reach the brief.
		const requests: InputItem[][] = [];
		const { harness, fetch } = await remoteHarness(requests);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("working on it"),
			fauxAssistantMessage("still working"),
			fauxAssistantMessage("more progress"),
			fauxAssistantMessage("nearly there"),
		]);
		await harness.session.prompt(BRIEF);
		await harness.session.prompt("wake: check the workspace");

		// When: the session compacts remotely, keeps working, and compacts remotely again.
		await harness.session.compact();
		const afterFirst = await nextRequestInput(harness);
		await harness.session.prompt("steer: fix your black screen");
		await harness.session.prompt("recall: those memories align");
		await harness.session.compact();
		const afterSecond = await nextRequestInput(harness);

		// Then: each next request replays the provider checkpoint and carries the brief once, as an explicit message.
		expect(fetch).toHaveBeenCalledTimes(2);
		for (const [input, checkpoint] of [
			[afterFirst, "encrypted-1"],
			[afterSecond, "encrypted-2"],
		] as const) {
			expect(input).toContainEqual({ type: "compaction", encrypted_content: checkpoint });
			expect(briefItems(input)).toEqual([verbatimBriefItem()]);
		}
	});

	it("keeps an oversized brief intact and refuses the over-window retry before another model call", async () => {
		// Given: a first prompt that alone exceeds the window, and a turn that stops for length.
		const oversizedBrief = "x".repeat(5000);
		const requests: InputItem[][] = [];
		const { harness } = await remoteHarness(
			requests,
			{ contextWindow: 1000, maxTokens: 100 },
			{ keepRecentTokens: 1, reserveTokens: 0 },
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("completed response"),
		]);

		// When: the length stop asks for compaction and a retry.
		await harness.session.prompt(oversizedBrief).catch(() => undefined);

		// Then: the remote checkpoint pins the whole brief outside the provider payload, and no model call is retried.
		const checkpoint = (await harness.sessionManager.getBranch()).findLast((entry) => entry.type === "compaction");
		expect(checkpoint?.type === "compaction" && checkpoint.details).toMatchObject({ mode: "openai-remote" });
		expect(requests).toHaveLength(1);
		expect(checkpoint?.type === "compaction" && checkpoint.firstUserMessage?.message).toMatchObject({
			role: "user",
			content: [{ type: "text", text: oversizedBrief }],
		});
		for (const messages of [
			(await harness.sessionManager.buildSessionContext()).messages,
			harness.agent.state.messages,
		]) {
			expect(
				messages.filter(
					(message) => message.role === "user" && JSON.stringify(message.content).includes(oversizedBrief),
				),
			).toHaveLength(1);
		}
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.getLastAssistantText()).not.toBe("completed response");
	});
});
