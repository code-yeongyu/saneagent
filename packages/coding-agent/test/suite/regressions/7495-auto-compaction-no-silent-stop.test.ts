import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type Model,
} from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession, AgentSessionEvent } from "../../../src/core/agent-session.ts";
import { createHarness, type Harness } from "../harness.ts";

const WINDOW = 128_000;
const API = "senpi-7495-deepseek-eco";

const usage = (input: number) => ({
	input,
	output: 80,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + 80,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function nextCompactionEnd(harness: Harness): Promise<Extract<AgentSessionEvent, { type: "compaction_end" }>> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			unsub();
			reject(new Error("timed out waiting for compaction_end"));
		}, 5_000);
		const unsub = harness.session.subscribe((ev) => {
			if (ev.type === "compaction_end") {
				clearTimeout(timer);
				unsub();
				resolve(ev);
			}
		});
	});
}

async function createDeepSeekEcoHarness(
	respond: (model: unknown, context: { messages: { content: unknown }[] }) => AssistantMessage,
): Promise<Harness> {
	const harness = await createHarness({
		settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 } },
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "read_chunk",
					label: "Read chunk",
					description: "Read a chunk of context",
					parameters: Type.Object({ n: Type.Number() }),
					execute: async (_id, params) => {
						const n = (params as { n: number }).n;
						return { content: [{ type: "text", text: `chunk-${n}: ${"word ".repeat(300)}` }], details: {} };
					},
				});
			},
		],
	});
	const streamImpl = (model: unknown, context: { messages: { content: unknown }[] }) => {
		const msg = respond(model, context);
		const done = { ...msg, api: API, provider: API, model: "deepseek-v4.1-flash-eco" };
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: done.stopReason, message: done } as never);
		stream.end(done);
		return stream;
	};
	registerApiProvider({ api: API, stream: streamImpl as never, streamSimple: streamImpl as never }, API);
	const model: Model<typeof API> = {
		...harness.getModel(),
		api: API,
		provider: API,
		id: "deepseek-v4.1-flash-eco",
		name: "DeepSeek V4.1 Flash Eco (128K)",
		baseUrl: API,
		contextWindow: WINDOW,
		maxTokens: 16_000,
	};
	const runtime = harness.modelRegistry.modelRuntime;
	await runtime.registerProvider(API, { api: API, apiKey: "test-key", baseUrl: API, models: [model] });
	const registered = runtime.getModel(API, "deepseek-v4.1-flash-eco");
	if (!registered) throw new Error("test setup: model was not registered");
	await harness.session.bindExtensions({});
	await harness.session.setModel(registered);
	return harness;
}

describe("senpi#7495: automatic compaction never silently stops a session", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		unregisterApiProviders(API);
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("splits a single tool-heavy turn on post-turn threshold auto-compaction instead of silently doing nothing", async () => {
		let step = 0;
		const harness = await createDeepSeekEcoHarness((_m, ctx) => {
			const lastText = JSON.stringify(ctx.messages.at(-1)?.content ?? "");
			if (lastText.includes("Summarize") || lastText.includes("<conversation>")) {
				return {
					...fauxAssistantMessage("## Goal\nCompleted chunk reads."),
					usage: usage(2_000),
				};
			}
			step += 1;
			if (step <= 2) {
				return {
					...fauxAssistantMessage([fauxToolCall("read_chunk", { n: step }, { id: `call-${step}` })], {
						stopReason: "toolUse",
					}),
					usage: usage(95_000),
				};
			}
			return {
				...fauxAssistantMessage([fauxText("Done reading chunks.")]),
				usage: usage(115_000),
			};
		});
		harnesses.push(harness);

		const endPromise = nextCompactionEnd(harness);
		await harness.session.prompt("Read two chunks and summarize.");
		const endEvent = await endPromise;

		expect(endEvent.result).toBeDefined();
		expect(harness.session.sessionManager.countCompactions()).toBeGreaterThanOrEqual(1);
	});

	it("surfaces an actionable error on compaction_end (never silent) when auto-compaction truly has nothing to compact, and keeps the session usable", async () => {
		const harness = await createDeepSeekEcoHarness(() => ({
			...fauxAssistantMessage([fauxText("Recovered on next prompt.")]),
			usage: usage(1_000),
		}));
		harnesses.push(harness);

		const endPromise = nextCompactionEnd(harness);
		const runAuto = Reflect.get(harness.session, "_runAutoCompaction") as (
			this: AgentSession,
			reason: "overflow" | "threshold",
			willRetry: boolean,
		) => Promise<boolean>;
		const started = await runAuto.call(harness.session, "overflow", true);
		const endEvent = await endPromise;

		expect(started).toBe(false);
		expect(endEvent.aborted).toBe(false);
		expect(endEvent.accepted).toBe(false);
		expect(endEvent.errorMessage).toContain("Nothing to compact");

		// Session remains usable for the next prompt.
		await harness.session.prompt("Next prompt after uncompactable auto-compaction.");
		const lastAssistant = harness.session.agent.state.messages.filter((m) => m.role === "assistant").at(-1);
		expect(lastAssistant?.role).toBe("assistant");
		expect(JSON.stringify(lastAssistant?.content)).toContain("Recovered on next prompt.");
	});
});
