import type { AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type JsonObject,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { ModelSwitchAuthError } from "../../src/core/model-switch-auth-error.ts";
import type { BuildSystemPromptOptions, ExtensionAPI } from "../../src/index.ts";
import { createHarness, getAssistantTexts, type Harness } from "./harness.ts";

async function seedBelowThresholdCompactionContext(harness: Harness): Promise<void> {
	const timestamp = Date.now() - 1_000;
	const model = harness.getModel();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "preflight context ".repeat(120) }],
		timestamp: timestamp - 1,
	});
	harness.sessionManager.appendMessage({
		...fauxAssistantMessage("preflight response"),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1_000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp,
	});
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
}

describe("AgentSession model and extension characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("setModel preserves its model-selection persistence and lifecycle contract", async () => {
		const modelEvents: string[] = [];
		const harness = await createHarness({
			settings: { defaultThinkingLevel: "low" },
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async (event) => {
						modelEvents.push(`${event.previousModel?.id ?? "none"}->${event.model.id}:${event.source}`);
					});
				},
			],
		});
		harnesses.push(harness);
		const nextModel = harness.getModel("faux-2")!;

		const initialRevision = harness.session.getMessageRevision();
		harness.session.setThinkingLevel("high");
		await harness.session.setModel(nextModel);

		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.session.getMessageRevision()).toBeGreaterThan(initialRevision);
		expect(harness.session.thinkingLevel).toBe("high");
		expect(harness.settingsManager.getDefaultProvider()).toBe(nextModel.provider);
		expect(harness.settingsManager.getDefaultModel()).toBe(nextModel.id);
		expect(harness.settingsManager.getDefaultThinkingLevel()).toBe("low");
		expect(modelEvents).toEqual(["faux-1->faux-2:set"]);
		expect(
			(await harness.sessionManager.getEntries())
				.filter((entry) => entry.type === "model_change")
				.map((entry) => `${entry.provider}/${entry.modelId}`),
		).toEqual([`${nextModel.provider}/${nextModel.id}`]);
	});

	it("emits model_select when a same-id model changes context window", async () => {
		// given
		const modelEvents: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "One", contextWindow: 32_000 }],
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async (event) => {
						modelEvents.push(`${event.previousModel?.contextWindow ?? 0}->${event.model.contextWindow}`);
					});
				},
			],
		});
		harnesses.push(harness);
		const initialRevision = harness.session.getMessageRevision();
		const expandedModel = { ...harness.getModel(), contextWindow: 800_000 };

		// when
		await harness.session.setModel(expandedModel);

		// then
		expect(modelEvents).toEqual(["32000->800000"]);
		expect(harness.session.getMessageRevision()).toBeGreaterThan(initialRevision);
	});

	it("uses a newly selected model for queued steering after the active turn finishes", async () => {
		// given
		let releaseToolExecution!: () => void;
		const toolReleased = new Promise<void>((resolve) => {
			releaseToolExecution = resolve;
		});
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait until the test releases the active turn",
			parameters: Type.Object({}),
			execute: async () => {
				await toolReleased;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			tools: [waitTool],
		});
		harnesses.push(harness);
		const nextModel = harness.getModel("faux-2");
		if (!nextModel) throw new Error("missing faux-2");
		const waitForToolStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start" && event.toolName === "wait") {
					unsubscribe();
					resolve();
				}
			});
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(_context, _options, _state, model) =>
				model.id === "faux-2"
					? fauxAssistantMessage("continued on the selected model")
					: fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 status code (no body)" }),
		]);

		// when
		const promptPromise = harness.session.prompt("start");
		await waitForToolStart;
		await harness.session.setModel(nextModel);
		await harness.session.prompt("queued after switch", { streamingBehavior: "steer" });
		releaseToolExecution();
		await promptPromise;

		// then
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-2"]);
		expect(getAssistantTexts(harness)).toContain("continued on the selected model");
		expect(
			harness.session.messages.filter((message) => message.role === "assistant" && message.stopReason === "error"),
		).toEqual([]);
	});

	it("cycles through favorite models and preserves the favorite thinking preference", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: false },
			],
		});
		harnesses.push(harness);
		const modelOne = harness.getModel("faux-1")!;
		const modelTwo = harness.getModel("faux-2")!;
		harness.session.setFavoriteModels([{ model: modelOne, thinkingLevel: "high" }, { model: modelTwo }] as Array<{
			model: Model<string>;
			thinkingLevel?: ThinkingLevel;
		}>);
		harness.session.setThinkingLevel("high");

		await harness.session.cycleModel();
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.session.thinkingLevel).toBe("off");

		await harness.session.cycleModel();
		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.session.thinkingLevel).toBe("high");
	});

	it("reports when every other favorite is rejected by the context budget", async () => {
		const skipped: string[] = [];
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", contextWindow: 20_000 },
				{ id: "faux-2", name: "Two", contextWindow: 5_120 },
				{ id: "faux-3", name: "Three", contextWindow: 6_000 },
			],
		});
		harnesses.push(harness);
		const [modelOne, modelTwo, modelThree] = harness.models;
		harness.session.setFavoriteModels([{ model: modelOne }, { model: modelTwo }, { model: modelThree }]);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "context ".repeat(3_000) }],
			timestamp: Date.now(),
		});
		harness.session.subscribe((event) => {
			if (event.type === "model_change_skipped") skipped.push(event.model.id);
		});

		const result = await harness.session.cycleModel();

		expect(result?.model.id).toBe("faux-1");
		expect(result?.skippedModels.map((model) => model.id)).toEqual(["faux-2", "faux-3"]);
		expect(skipped).toEqual(["faux-2", "faux-3"]);
	});

	it("skips an exhausted-context favorite and cycles to the next usable model", async () => {
		const skipped: string[] = [];
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", contextWindow: 20_000 },
				{ id: "faux-2", name: "Too Small", contextWindow: 5_120 },
				{ id: "faux-3", name: "Three", contextWindow: 100_000 },
			],
		});
		harnesses.push(harness);
		const [modelOne, modelTwo, modelThree] = harness.models;
		harness.session.setFavoriteModels([{ model: modelOne }, { model: modelTwo }, { model: modelThree }]);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "context ".repeat(3_000) }],
			timestamp: Date.now(),
		});
		harness.session.subscribe((event) => {
			if (event.type === "model_change_skipped") skipped.push(event.model.id);
		});

		await harness.session.cycleModel();

		expect(harness.session.model?.id).toBe("faux-3");
		expect(skipped).toEqual(["faux-2"]);
	});

	it("clamps thinking levels to model capabilities and cycles available levels", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", reasoning: false }] });
		harnesses.push(harness);

		harness.session.setThinkingLevel("high");
		expect(harness.session.thinkingLevel).toBe("off");
		expect(harness.session.cycleThinkingLevel()).toBeUndefined();
	});

	it("cycles xhigh before max when both are supported", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", reasoning: true }] });
		harnesses.push(harness);
		harness.getModel().thinkingLevelMap = { xhigh: "xhigh", max: "max" };

		expect(harness.session.getAvailableThinkingLevels()).toEqual([
			"off",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		harness.session.setThinkingLevel("high");
		expect(harness.session.cycleThinkingLevel()).toBe("xhigh");
		expect(harness.session.cycleThinkingLevel()).toBe("max");
		expect(harness.session.cycleThinkingLevel()).toBe("off");
	});

	it("cycles a map-less gpt-5.6-sol model from xhigh to max", async () => {
		const harness = await createHarness({ models: [{ id: "gpt-5.6-sol", reasoning: true }] });
		harnesses.push(harness);
		harness.getModel().api = "openai-responses";

		harness.session.setThinkingLevel("xhigh");
		expect(harness.session.cycleThinkingLevel()).toBe("max");
		expect(harness.session.thinkingLevel).toBe("max");
		expect(harness.session.cycleThinkingLevel()).toBe("off");
	});

	it("throws when setModel is called without configured auth", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			withConfiguredAuth: false,
		});
		harnesses.push(harness);

		await expect(harness.session.setModel(harness.getModel("faux-2")!)).rejects.toBeInstanceOf(ModelSwitchAuthError);
	});

	it("allows extension tool_call handlers to block tool execution", async () => {
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async () => {
				throw new Error("tool should have been blocked");
			},
		};
		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", async () => ({ block: true, reason: "Blocked by test" }));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			(context) => {
				const toolResult = context.messages.find((message) => message.role === "toolResult");
				const errorText =
					toolResult?.role === "toolResult"
						? toolResult.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage(errorText);
			},
		]);

		await harness.session.prompt("hi");

		expect(getAssistantTexts(harness)).toContain("Blocked by test");
		expect(
			harness.session.messages.find((message) => message.role === "toolResult" && message.isError),
		).toBeDefined();
	});

	it("emits hook status events around extension tool hooks", async () => {
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				return { content: [{ type: "text", text }], details: { text } };
			},
		};
		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [
				{
					path: "<builtin:permission-system>",
					factory: (pi) => {
						pi.on("tool_call", async () => undefined);
						pi.on("tool_result", async () => undefined);
					},
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("hi");

		const hookEvents = harness.eventsOfType("tool_hook_status");
		expect(
			hookEvents.map(
				(event) => `${event.phase}:${event.hookName}:${event.phase === "end" ? event.status : "running"}`,
			),
		).toEqual([
			"start:PreToolUse:running",
			"end:PreToolUse:completed",
			"start:PostToolUse:running",
			"end:PostToolUse:completed",
		]);
		expect(hookEvents[0]).toMatchObject({
			phase: "start",
			hookName: "PreToolUse",
			toolName: "echo",
			statusMessage: "matching project rules",
			extensionPath: "<builtin:permission-system>",
		});
		expect(hookEvents[0]?.toolCallId).toMatch(/^tool:/);
	});

	it("allows extension tool_result handlers to modify tool results", async () => {
		const toolUsage: Usage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const patchedToolUsage: Usage = {
			input: 5,
			output: 6,
			cacheRead: 7,
			cacheWrite: 8,
			totalTokens: 26,
			cost: { input: 0.5, output: 0.6, cacheRead: 0.7, cacheWrite: 0.8, total: 2.6 },
		};
		let observedToolUsage: Usage | undefined;
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				return { content: [{ type: "text", text }], details: { text }, usage: toolUsage };
			},
		};
		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", async (event) => {
						observedToolUsage = event.usage;
						return {
							content: [{ type: "text", text: "patched result" }],
							details: { patched: true },
							usage: patchedToolUsage,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			(context) => {
				const toolResult = context.messages.find((message) => message.role === "toolResult");
				const text =
					toolResult?.role === "toolResult"
						? toolResult.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage(text);
			},
		]);

		await harness.session.prompt("hi");

		expect(getAssistantTexts(harness)).toContain("patched result");
		const toolResult = harness.session.messages.find(
			(message) =>
				message.role === "toolResult" &&
				typeof message.details === "object" &&
				message.details !== null &&
				!Array.isArray(message.details) &&
				(message.details as JsonObject).patched === true,
		);
		expect(observedToolUsage).toEqual(toolUsage);
		expect(toolResult).toBeDefined();
		expect(toolResult?.role === "toolResult" ? toolResult.usage : undefined).toEqual(patchedToolUsage);
	});

	it("allows extension context handlers to modify messages before the LLM call", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("context", async (event) => ({
						messages: event.messages.map((message) =>
							message.role === "user"
								? { ...message, content: [{ type: "text", text: "rewritten" }], timestamp: message.timestamp }
								: message,
						),
					}));
				},
			],
		});
		harnesses.push(harness);
		let providerUserText = "";
		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				providerUserText =
					user && typeof user.content !== "string"
						? user.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("original");

		expect(providerUserText).toBe("rewritten");
		const storedUserMessage = harness.session.messages.find((message) => message.role === "user");
		expect(storedUserMessage?.role).toBe("user");
		if (storedUserMessage?.role === "user") {
			expect(storedUserMessage.content).toEqual([{ type: "text", text: "original" }]);
		}
	});

	it("allows extension input handlers to transform or handle input", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const transformedHarness = await createHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.on("input", async (event) => {
						if (event.text === "ping") {
							return { action: "handled" };
						}
						return { action: "transform", text: `transformed:${event.text}` };
					});
				},
			],
		});
		harnesses.push(transformedHarness);
		let providerUserText = "";
		transformedHarness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				providerUserText =
					user && typeof user.content !== "string"
						? user.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage("done");
			},
		]);

		await transformedHarness.session.prompt("hello");
		await transformedHarness.session.prompt("ping");

		expect(providerUserText).toBe("transformed:hello");
		expect(transformedHarness.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
		expect(extensionApi).toBeDefined();
	});

	it("allows extension commands to inspect live system prompt options", async () => {
		const seenOptions: BuildSystemPromptOptions[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("inspect-options", {
						description: "Inspect system prompt options",
						handler: async (_args, ctx) => {
							const options = ctx.getSystemPromptOptions();
							seenOptions.push(options);
							options.selectedTools?.push("mutated_tool");
						},
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("/inspect-options");
		await harness.session.prompt("/inspect-options");

		expect(seenOptions).toHaveLength(2);
		expect(seenOptions[0]).toBe(seenOptions[1]);
		expect(seenOptions[0]?.cwd).toBe(harness.tempDir);
		expect(seenOptions[0]?.selectedTools).toContain("read");
		expect(seenOptions[1]?.selectedTools).toContain("mutated_tool");
	});

	it.each([
		{
			label: "next-turn and before_agent_start custom state on a normal prompt",
			beforeAgentStartCalls: 1,
			admit: async (harness: Harness, oversized: string) => {
				await harness.session.sendCustomMessage(
					{ customType: "oversized-next-turn", content: oversized, display: false },
					{ deliverAs: "nextTurn" },
				);
				return await harness.session.prompt("normal prompt after initial preflight");
			},
		},
		{
			label: "trigger-turn custom state",
			beforeAgentStartCalls: 1,
			admit: async (harness: Harness, oversized: string) =>
				await harness.session.sendCustomMessage(
					{ customType: "oversized-trigger-turn", content: oversized, display: false },
					{ triggerTurn: true },
				),
		},
	])("rejects a fully assembled oversized request for $label before its provider call", async (scenario) => {
		const oversized = "final request content ".repeat(4_000);
		let beforeAgentStartCalls = 0;
		let compactionRequests = 0;
		const harness = await createHarness({
			models: [{ id: "final-request-preflight", contextWindow: 5_000, maxTokens: 1_000 }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1_000 } },
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => {
						beforeAgentStartCalls += 1;
						return {
							message: {
								customType: "oversized-before-agent-start",
								content: oversized,
								display: false,
							},
						};
					});
					pi.on("session_before_compact", () => {
						compactionRequests += 1;
						return {
							cancel: true,
							rejectionCause: "cancelled-by-extension",
							reason: "final assembled request must not reach the provider",
						};
					});
				},
			],
		});
		harnesses.push(harness);
		await seedBelowThresholdCompactionContext(harness);
		harness.setResponses([fauxAssistantMessage("provider must not receive the oversized request")]);

		const error = await scenario.admit(harness, oversized).then(
			() => undefined,
			(reason: unknown) => reason,
		);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(
			"Context remains above the compaction threshold because compaction did not complete",
		);
		expect(beforeAgentStartCalls).toBe(scenario.beforeAgentStartCalls);
		expect(compactionRequests).toBe(1);
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("allows before_agent_start handlers to inject custom messages and modify the system prompt", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => ({
						message: {
							customType: "before-start",
							content: "injected",
							display: true,
							details: { injected: true },
						},
						systemPrompt: `${event.systemPrompt}\n\nextra instructions`,
					}));
				},
			],
		});
		harnesses.push(harness);
		let providerSystemPrompt = "";
		let sawInjectedUserMessage = false;
		harness.setResponses([
			(context) => {
				providerSystemPrompt = getCurrentSystemPrompt(context.messages);
				sawInjectedUserMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "injected"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("hello");

		expect(providerSystemPrompt).toContain("extra instructions");
		expect(sawInjectedUserMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "before-start"),
		).toBe(true);
	});

	it("bindExtensions emits session_start and reload emits session_shutdown then session_start", async () => {
		const lifecycleEvents: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async (event) => {
						lifecycleEvents.push(`start:${event.reason}`);
					});
					pi.on("session_shutdown", async (event) => {
						lifecycleEvents.push(`shutdown:${event.reason}`);
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.bindExtensions({ shutdownHandler: () => {} });
		await harness.session.reload();

		expect(lifecycleEvents).toEqual(["start:startup", "shutdown:reload", "start:reload"]);
	});
});
