import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "../src/types.ts";
import { catalogModel } from "./catalog-models.ts";

type AnthropicModel = Model<"anthropic-messages">;

function anthropicModel(where: (model: AnthropicModel) => boolean, need: string): AnthropicModel {
	return catalogModel("anthropic", "anthropic-messages", where, need);
}

const isAdaptive = (model: AnthropicModel) => model.compat?.forceAdaptiveThinking === true;
const canDisableThinking = (model: AnthropicModel) => model.compat?.supportsDisabledThinking !== false;
const hasMidConvoEffort = (model: AnthropicModel) => model.compat?.supportsMidConvoEffort === true;

/** Budget-based (`thinking.type: "enabled"`) reasoning: the pre-adaptive Claude families. */
const budgetModel = () =>
	anthropicModel((model) => model.reasoning && !isAdaptive(model), "budget (non-adaptive) thinking");
/** Adaptive thinking with request-level effort and no native `xhigh` tier (Opus/Sonnet 4.6 shape). */
const adaptiveModel = () =>
	anthropicModel(
		(model) =>
			isAdaptive(model) &&
			canDisableThinking(model) &&
			!hasMidConvoEffort(model) &&
			model.thinkingLevelMap?.xhigh === undefined,
		"adaptive thinking without native xhigh",
	);
/** Adaptive thinking with the native `xhigh` tier; `fixedTemperature` splits the Opus 4.7+/Sonnet 5 rows. */
const xhighAdaptiveModel = (fixedTemperature: boolean) =>
	anthropicModel(
		(model) =>
			isAdaptive(model) &&
			canDisableThinking(model) &&
			!hasMidConvoEffort(model) &&
			model.thinkingLevelMap?.xhigh === "xhigh" &&
			(model.compat?.supportsTemperature === false) === fixedTemperature,
		`adaptive thinking with native xhigh and ${fixedTemperature ? "fixed" : "adjustable"} temperature`,
	);
/** Adaptive thinking with per-message effort markers that still accepts disabled thinking (Opus 5 shape). */
const midConvoEffortModel = () =>
	anthropicModel(
		(model) => isAdaptive(model) && canDisableThinking(model) && hasMidConvoEffort(model),
		"adaptive thinking with per-message effort that can be disabled",
	);
/** A family that rejects `thinking: {type: "disabled"}` (Fable 5 shape). */
const disableRejectingModel = () =>
	anthropicModel(
		(model) => isAdaptive(model) && !canDisableThinking(model) && !hasMidConvoEffort(model),
		"adaptive thinking that rejects disabled thinking",
	);

interface AnthropicThinkingPayload {
	thinking?: { type: string; budget_tokens?: number; display?: string };
	output_config?: { effort?: string };
}

function makePayloadCaptureContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

async function capturePayload(
	model: Model<"anthropic-messages">,
	options?: SimpleStreamOptions,
): Promise<AnthropicThinkingPayload> {
	let capturedPayload: AnthropicThinkingPayload | undefined;
	const payloadCaptureModel: Model<"anthropic-messages"> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const s = streamSimple(payloadCaptureModel, makePayloadCaptureContext(), {
		...options,
		apiKey: "fake-key",
		onPayload: (payload) => {
			capturedPayload = payload as AnthropicThinkingPayload;
			return payload;
		},
	});

	await s.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

interface RunResult {
	thinkingEventCount: number;
	thinkingCharCount: number;
	text: string;
	contentTypes: string[];
}

function makeE2EContext(): Context {
	return {
		systemPrompt: "You are a precise assistant. Follow the requested output format exactly.",
		messages: [
			{
				role: "user",
				content:
					"Before replying, carefully solve 36863 * 5279 internally. Then reply with the word pong repeated exactly 40 times, separated by single spaces. Do not add any other text.",
				timestamp: Date.now(),
			},
		],
	};
}

function countPongs(text: string): number {
	return text.match(/\bpong\b/gi)?.length ?? 0;
}

async function runWithoutReasoning(model: Model<"anthropic-messages">): Promise<RunResult> {
	const s = streamSimple(model, makeE2EContext(), {
		temperature: 0,
		maxTokens: 160,
	});

	let thinkingEventCount = 0;
	let thinkingCharCount = 0;

	for await (const event of s) {
		if (event.type === "thinking_start" || event.type === "thinking_end") {
			thinkingEventCount += 1;
		}
		if (event.type === "thinking_delta") {
			thinkingEventCount += 1;
			thinkingCharCount += event.delta.length;
		}
	}

	const response = await s.result();
	expect(response.stopReason, response.errorMessage).toBe("stop");

	const text = response.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("")
		.trim();

	return {
		thinkingEventCount,
		thinkingCharCount,
		text,
		contentTypes: response.content.map((block) => block.type),
	};
}

describe("Anthropic thinking disable payload", () => {
	it("sends thinking.type=disabled for budget-based reasoning models when thinking is off", async () => {
		const payload = await capturePayload(budgetModel());

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("sends thinking.type=disabled for adaptive reasoning models when thinking is off", async () => {
		const payload = await capturePayload(adaptiveModel());

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("sends thinking.type=disabled for native-xhigh models with fixed temperature when thinking is off", async () => {
		const payload = await capturePayload(xhighAdaptiveModel(true));

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("pins effort low without a thinking block for families that reject disabled thinking", async () => {
		const payload = await capturePayload(disableRejectingModel());

		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toEqual({ effort: "low" });
	});

	it("sends thinking.type=disabled for per-message-effort models when thinking is off", async () => {
		const payload = await capturePayload(midConvoEffortModel());

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("never sends thinking.type=disabled for a custom Fable model with no catalog metadata", async () => {
		const { thinkingLevelMap: _thinkingLevelMap, ...rest } = adaptiveModel();
		// A models.json-defined entry carries no generated compat and no thinking level map; only its id names the family.
		const custom: Model<"anthropic-messages"> = {
			...rest,
			id: "claude-fable-5",
			name: "Claude Fable 5",
			provider: "custom-gateway",
			compat: {},
		};
		const payload = await capturePayload(custom);

		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toEqual({ effort: "low" });
	});

	it("pins effort low for a custom Mythos model with no catalog metadata", async () => {
		const { thinkingLevelMap: _thinkingLevelMap, ...rest } = adaptiveModel();
		// Same family as Fable 5, but no catalog row exists for it at all.
		const custom: Model<"anthropic-messages"> = {
			...rest,
			id: "claude-mythos-5",
			name: "Claude Mythos 5",
			provider: "custom-gateway",
			compat: {},
		};
		const payload = await capturePayload(custom);

		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toEqual({ effort: "low" });
	});

	it("sends thinking.type=disabled for native-xhigh models with adjustable temperature when thinking is off", async () => {
		const payload = await capturePayload(xhighAdaptiveModel(false));

		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});

	it("uses adaptive thinking for native-xhigh models with fixed temperature when reasoning is enabled", async () => {
		const payload = await capturePayload(xhighAdaptiveModel(true), { reasoning: "high" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("uses adaptive thinking for native-xhigh models with adjustable temperature when reasoning is enabled", async () => {
		const payload = await capturePayload(xhighAdaptiveModel(false), { reasoning: "high" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("maps xhigh reasoning to effort=xhigh for native-xhigh models", async () => {
		const payload = await capturePayload(xhighAdaptiveModel(true), { reasoning: "xhigh" });

		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "xhigh" });
	});

	it("omits previous assistant thinking blocks from normal adaptive-model follow-ups when thinking is off", async () => {
		let capturedPayload: { messages?: Array<{ role: string; content: unknown }> } | undefined;
		const model = {
			...adaptiveModel(),
			baseUrl: "http://127.0.0.1:9",
		};
		const previousAssistant: AssistantMessage = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: model.id,
			content: [
				{
					type: "thinking",
					thinking: "prior signed thinking",
					thinkingSignature: "opaque-signature",
				},
				{ type: "text", text: "previous answer" },
			],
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

		const s = streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: "first turn", timestamp: Date.now() },
					previousAssistant,
					{ role: "user", content: "follow-up", timestamp: Date.now() },
				],
			},
			{
				apiKey: "fake-key",
				onPayload: (payload) => {
					capturedPayload = payload as { messages?: Array<{ role: string; content: unknown }> };
					return payload;
				},
			},
		);

		await s.result();

		const assistantMessage = capturedPayload?.messages?.find((message) => message.role === "assistant");
		expect(assistantMessage?.content).toEqual([{ type: "text", text: "previous answer" }]);
	});

	it("preserves previous assistant thinking blocks for tool result follow-ups when thinking is off", async () => {
		let capturedPayload: { messages?: Array<{ role: string; content: unknown }> } | undefined;
		const model = {
			...adaptiveModel(),
			baseUrl: "http://127.0.0.1:9",
		};
		const previousAssistant: AssistantMessage = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: model.id,
			content: [
				{
					type: "thinking",
					thinking: "tool-use thinking",
					thinkingSignature: "tool-signature",
				},
				{
					type: "toolCall",
					id: "toolu_123",
					name: "read",
					arguments: { path: "README.md" },
				},
			],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};

		const s = streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: "read a file", timestamp: Date.now() },
					previousAssistant,
					{
						role: "toolResult",
						toolCallId: "toolu_123",
						toolName: "read",
						content: [{ type: "text", text: "file contents" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: "fake-key",
				onPayload: (payload) => {
					capturedPayload = payload as { messages?: Array<{ role: string; content: unknown }> };
					return payload;
				},
			},
		);

		await s.result();

		const assistantMessage = capturedPayload?.messages?.find((message) => message.role === "assistant");
		expect(assistantMessage?.content).toEqual([
			{ type: "thinking", thinking: "tool-use thinking", signature: "tool-signature" },
			{ type: "tool_use", id: "toolu_123", name: "read", input: { path: "README.md" } },
		]);
	});

	it("replays signed Anthropic thinking text without rewriting protected content", async () => {
		// given a signed thinking block whose text must stay byte-for-byte tied to its signature
		let capturedPayload: { messages?: Array<{ role: string; content: unknown }> } | undefined;
		const model = {
			...adaptiveModel(),
			baseUrl: "http://127.0.0.1:9",
		};
		const protectedThinking = `tool-use thinking ${String.fromCharCode(0xd83d)}`;
		const previousAssistant: AssistantMessage = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: model.id,
			content: [
				{
					type: "thinking",
					thinking: protectedThinking,
					thinkingSignature: "tool-signature",
				},
				{
					type: "toolCall",
					id: "toolu_123",
					name: "read",
					arguments: { path: "README.md" },
				},
			],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};

		// when the tool-result follow-up is serialized for Anthropic replay
		const s = streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: "read a file", timestamp: Date.now() },
					previousAssistant,
					{
						role: "toolResult",
						toolCallId: "toolu_123",
						toolName: "read",
						content: [{ type: "text", text: "file contents" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: "fake-key",
				onPayload: (payload) => {
					capturedPayload = payload as { messages?: Array<{ role: string; content: unknown }> };
					return payload;
				},
			},
		);

		await s.result();

		// then the protected thinking payload is not normalized, trimmed, or otherwise rewritten
		const assistantMessage = capturedPayload?.messages?.find((message) => message.role === "assistant");
		expect(assistantMessage?.content).toEqual([
			{ type: "thinking", thinking: protectedThinking, signature: "tool-signature" },
			{ type: "tool_use", id: "toolu_123", name: "read", input: { path: "README.md" } },
		]);
	});

	it("preserves previous assistant redacted thinking blocks for tool result follow-ups when thinking is off", async () => {
		// given an opaque redacted thinking block from the same Anthropic model
		let capturedPayload: { messages?: Array<{ role: string; content: unknown }> } | undefined;
		const model = {
			...adaptiveModel(),
			baseUrl: "http://127.0.0.1:9",
		};
		const previousAssistant: AssistantMessage = {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: model.id,
			content: [
				{
					type: "thinking",
					thinking: "[Reasoning redacted]",
					thinkingSignature: "opaque-redacted-payload",
					redacted: true,
				},
				{
					type: "toolCall",
					id: "toolu_123",
					name: "read",
					arguments: { path: "README.md" },
				},
			],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};

		// when the tool-result follow-up is serialized
		const s = streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: "read a file", timestamp: Date.now() },
					previousAssistant,
					{
						role: "toolResult",
						toolCallId: "toolu_123",
						toolName: "read",
						content: [{ type: "text", text: "file contents" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: "fake-key",
				onPayload: (payload) => {
					capturedPayload = payload as { messages?: Array<{ role: string; content: unknown }> };
					return payload;
				},
			},
		);

		await s.result();

		// then the opaque redacted payload is replayed before its matching tool_use without cache metadata
		const assistantMessage = capturedPayload?.messages?.find((message) => message.role === "assistant");
		expect(assistantMessage?.content).toEqual([
			{ type: "redacted_thinking", data: "opaque-redacted-payload" },
			{ type: "tool_use", id: "toolu_123", name: "read", input: { path: "README.md" } },
		]);
	});
});

describe.skipIf(!process.env.ANTHROPIC_API_KEY)("Anthropic thinking disable E2E", () => {
	it("disables thinking for Claude reasoning models", { retry: 2, timeout: 30000 }, async () => {
		const result = await runWithoutReasoning(budgetModel());

		expect(result.thinkingEventCount).toBe(0);
		expect(result.thinkingCharCount).toBe(0);
		expect(result.contentTypes).not.toContain("thinking");
		expect(countPongs(result.text)).toBeGreaterThanOrEqual(35);
	});
});
