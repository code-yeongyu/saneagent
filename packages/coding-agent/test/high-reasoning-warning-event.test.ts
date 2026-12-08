import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { type AssistantMessage, type AssistantMessageEvent, EventStream } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { isSensitiveHighReasoningModel } from "../src/core/high-reasoning-warning.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { supportsXhigh } from "../src/core/thinking-levels.ts";
import { createAuthenticatedModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";
import { catalogModel } from "../../ai/test/catalog-model.ts";

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

function sensitiveModel(id = "gpt-5.6-sol", provider = "anthropic"): Model<Api> {
	return {
		id,
		provider,
		reasoning: true,
		api: "anthropic-messages",
		contextWindow: 200_000,
		maxTokens: 8192,
		thinkingLevelMap: { xhigh: "xhigh", max: "max" },
	} as unknown as Model<Api>;
}

function plainModel(): Model<Api> {
	return catalogModel(
		"anthropic",
		"anthropic-messages",
		(model) => supportsXhigh(model) && !isSensitiveHighReasoningModel(model),
	);
}

type HighReasoningWarningEvent = Extract<AgentSessionEvent, { type: "high_reasoning_warning" }>;

function warningEvents(events: AgentSessionEvent[]): HighReasoningWarningEvent[] {
	return events.filter((event): event is HighReasoningWarningEvent => event.type === "high_reasoning_warning");
}

describe("AgentSession high_reasoning_warning event", () => {
	let session: AgentSession;
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-hrw-${Date.now()}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		if (session) session.dispose();
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true });
	});

	async function createSession(initialModel: Model<Api> = plainModel()): Promise<{
		session: AgentSession;
		events: AgentSessionEvent[];
	}> {
		const events: AgentSessionEvent[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: initialModel, systemPrompt: "Test", tools: [] },
			streamFn: () => {
				const stream = new MockAssistantStream();
				queueMicrotask(() => {
					const msg: AssistantMessage = {
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
						api: "anthropic-messages",
						provider: "anthropic",
						model: "mock",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: "stop", message: msg });
				});
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createAuthenticatedModelRegistry(authStorage, tempDir);

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});
		session.subscribe((event) => {
			events.push(event);
		});
		return { session, events };
	}

	it("emits high_reasoning_warning when a sensitive model is raised to xhigh", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel();
		session.setThinkingLevel("xhigh");
		expect(warningEvents(events).length).toBe(1);
		const e = warningEvents(events)[0] as { type: string; modelId: string; provider: string; thinkingLevel: string };
		expect(e.type).toBe("high_reasoning_warning");
		expect(e.modelId).toBe("gpt-5.6-sol");
		expect(e.provider).toBe("anthropic");
		expect(e.thinkingLevel).toBe("xhigh");
	});

	it("does not emit when a sensitive model is set to high (not 'above high')", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel();
		session.setThinkingLevel("high");
		expect(warningEvents(events).length).toBe(0);
	});

	it("stays quiet for GPT-6 Astra at high and warns once it is raised to xhigh", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel("gpt-6-astra", "chatgpt-subscription");
		session.setThinkingLevel("high");
		expect(warningEvents(events)).toEqual([]);
		session.setThinkingLevel("xhigh");
		expect(warningEvents(events).map((e) => [e.modelId, e.thinkingLevel])).toEqual([["gpt-6-astra", "xhigh"]]);
	});

	it("warns for GPT-6 Astra selected straight at max", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel("gpt-6-astra", "chatgpt-subscription");
		session.setThinkingLevel("max");
		expect(warningEvents(events).map((e) => [e.modelId, e.thinkingLevel])).toEqual([["gpt-6-astra", "max"]]);
	});

	it("does not emit when a non-sensitive model is raised to xhigh", async () => {
		const { session, events } = await createSession(plainModel());
		session.setThinkingLevel("xhigh");
		expect(warningEvents(events).length).toBe(0);
	});

	it("dedupes: raising to xhigh twice emits exactly one warning", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel();
		session.setThinkingLevel("xhigh");
		session.setThinkingLevel("xhigh");
		expect(warningEvents(events).length).toBe(1);
	});

	it("does not re-emit while revisiting high reasoning levels", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel();

		session.setThinkingLevel("xhigh");
		session.setThinkingLevel("high");
		session.setThinkingLevel("xhigh");
		session.setThinkingLevel("max");
		session.setThinkingLevel("medium");
		session.setThinkingLevel("max");

		expect(warningEvents(events)).toHaveLength(1);
	});

	it("does not re-emit when moving directly from xhigh to max", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel();

		session.setThinkingLevel("xhigh");
		session.setThinkingLevel("max");

		expect(warningEvents(events)).toHaveLength(1);
	});

	it("does not re-emit after leaving and returning to the same sensitive model", async () => {
		const model = sensitiveModel();
		const { session, events } = await createSession();
		session.agent.state.model = model;
		session.setThinkingLevel("xhigh");

		await session.setModel(plainModel());
		await session.setModel(model);

		expect(warningEvents(events)).toHaveLength(1);
	});

	it("emits when switching to a different sol variant while already at xhigh", async () => {
		const { session, events } = await createSession();
		session.agent.state.model = sensitiveModel("gpt-5.6-sol");
		session.setThinkingLevel("xhigh");
		expect(warningEvents(events).length).toBe(1);
		await session.setModel(sensitiveModel("openai/gpt-5.6-sol-pro"));
		expect(warningEvents(events).length).toBe(2);
	});

	it("warns each sensitive model once across revisits", async () => {
		const firstModel = sensitiveModel("gpt-5.6-sol");
		const secondModel = sensitiveModel("openai/gpt-5.6-sol-pro");
		const { session, events } = await createSession();
		session.agent.state.model = firstModel;
		session.setThinkingLevel("xhigh");

		await session.setModel(secondModel);
		await session.setModel(firstModel);

		expect(warningEvents(events).map((event) => event.modelId)).toEqual(["gpt-5.6-sol", "openai/gpt-5.6-sol-pro"]);
	});
});
