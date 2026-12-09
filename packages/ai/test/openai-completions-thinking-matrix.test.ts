import { describe, expect, it } from "vitest";
import { stream, streamSimple } from "../src/api/openai-completions.ts";
import { getModels } from "../src/compat.ts";
import type { BuiltinProvider } from "../src/providers/all.ts";
import type { Context, Model, ModelThinkingLevel, SimpleStreamOptions } from "../src/types.ts";

import { normalizeContext } from "../src/utils/transcript.ts";
import { catalogModel } from "./catalog-model.ts";

type CapturedPayload = {
	reasoning?: { effort?: string };
	reasoning_effort?: string;
	thinking?: { type?: string } | string;
};

const context: Context = {
	messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
};

/** The same model with no catalog ladder, so the provider's no-metadata fallback ladder applies. */
function withoutCatalogLadder(model: Model<"openai-completions">): Model<"openai-completions"> {
	const { thinkingLevelMap: _catalogLadder, ...rest } = model;
	return rest;
}

async function capturePayload(
	model: Model<"openai-completions">,
	reasoning?: SimpleStreamOptions["reasoning"],
): Promise<CapturedPayload> {
	let capturedPayload: CapturedPayload | undefined;
	const payloadCaptureModel: Model<"openai-completions"> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const result = streamSimple(payloadCaptureModel, normalizeContext(context), {
		apiKey: "fake-key",
		...(reasoning === undefined ? {} : { reasoning }),
		onPayload: (payload) => {
			capturedPayload = payload as CapturedPayload;
			return payload;
		},
	});

	await result.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

async function captureDirectPayload(
	model: Model<"openai-completions">,
	reasoningEffort: ModelThinkingLevel,
): Promise<CapturedPayload> {
	let capturedPayload: CapturedPayload | undefined;
	const payloadCaptureModel: Model<"openai-completions"> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const result = stream(payloadCaptureModel, normalizeContext(context), {
		apiKey: "fake-key",
		reasoningEffort: reasoningEffort as Exclude<ModelThinkingLevel, "off">,
		onPayload: (payload) => {
			capturedPayload = payload as CapturedPayload;
			return payload;
		},
	});

	await result.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

function getOpenAICompletionsModel(provider: BuiltinProvider, id: string): Model<"openai-completions"> {
	const model = (getModels(provider) as Model<"openai-completions">[]).find((candidate) => candidate.id === id);
	if (model?.api !== "openai-completions") {
		throw new Error(`Expected OpenAI Completions model ${provider}/${id}`);
	}
	return model;
}

// A live catalog id leaves the catalog on regeneration (v2026.10.19-1 dropped deepseek/deepseek-r1), so the DeepSeek
// cases take any OpenRouter DeepSeek reasoner the catalog marks reasoning-mandatory.
function getOpenRouterDeepSeekReasoner(): Model<"openai-completions"> {
	const model = (getModels("openrouter") as Model<"openai-completions">[]).find(
		(candidate) =>
			candidate.api === "openai-completions" &&
			candidate.id.includes("deepseek") &&
			candidate.reasoning &&
			candidate.thinkingLevelMap?.off === null &&
			candidate.compat?.thinkingFormat === "openrouter",
	);
	if (!model)
		throw new Error("the OpenRouter catalog has no reasoning-mandatory DeepSeek model on openai-completions");
	return model;
}

// Alibaba Token Plan retires DeepSeek ids too (v2026.11.30 dropped deepseek-v3.2); any of its DeepSeek-format
// reasoners carries the two-tier high/max ladder.
function getAlibabaDeepSeekReasoner(): Model<"openai-completions"> {
	return catalogModel(
		"alibaba-token-plan",
		"openai-completions",
		(model) => model.reasoning && model.compat?.thinkingFormat === "deepseek",
	);
}

// The MiMo ladder keys on the `mimo` id token (openai-completions.ts), so any OpenRouter MiMo reasoner exercises it.
function getOpenRouterMiMoReasoner(): Model<"openai-completions"> {
	return catalogModel(
		"openrouter",
		"openai-completions",
		(model) => /\bmimo\b/.test(model.id) && model.reasoning && model.compat?.thinkingFormat === "openrouter",
	);
}

describe("OpenAI Completions thinking ladder fallbacks", () => {
	it("infers the GPT-6 Astra ladder for map-less custom models", async () => {
		const model = {
			id: "gpt-6-astra",
			name: "GPT-6 Astra",
			api: "openai-completions",
			provider: "quotio-openai",
			baseUrl: "http://localhost:8000/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1050000,
			maxTokens: 128000,
		} satisfies Model<"openai-completions">;

		expect(await capturePayload(model, "minimal")).toMatchObject({ reasoning_effort: "low" });
		expect(await capturePayload(model)).toMatchObject({ reasoning_effort: "low" });
		expect(await captureDirectPayload(model, "xhigh")).toMatchObject({ reasoning_effort: "xhigh" });
		expect(await captureDirectPayload(model, "max")).toMatchObject({ reasoning_effort: "max" });
	});

	it.each([
		{
			name: "DeepSeek's two-tier ladder on Alibaba Token Plan",
			model: getAlibabaDeepSeekReasoner(),
			reasoning: "minimal" as const,
			expected: { thinking: { type: "enabled" }, reasoning_effort: "high" },
		},
		{
			name: "DeepSeek's max tier on Alibaba Token Plan",
			model: getAlibabaDeepSeekReasoner(),
			reasoning: "xhigh" as const,
			expected: { thinking: { type: "enabled" }, reasoning_effort: "max" },
		},
		{
			name: "OpenRouter DeepSeek's high-only fallback ladder",
			model: withoutCatalogLadder(getOpenRouterDeepSeekReasoner()),
			reasoning: "minimal" as const,
			expected: { reasoning: { effort: "high" } },
		},
		{
			name: "OpenRouter MiMo's minimal-to-low mapping",
			model: getOpenRouterMiMoReasoner(),
			reasoning: "minimal" as const,
			expected: { reasoning: { effort: "low" } },
		},
		{
			name: "OpenRouter Kimi K3's minimal-to-low mapping",
			model: getOpenAICompletionsModel("openrouter", "moonshotai/kimi-k3"),
			reasoning: "minimal" as const,
			expected: { reasoning: { effort: "low" } },
		},
		{
			name: "the default GLM-5.2 max tier",
			model: getOpenAICompletionsModel("alibaba-token-plan", "glm-5.2"),
			reasoning: "max" as const,
			expected: { reasoning_effort: "max" },
		},
	])("uses $name", async ({ model, reasoning, expected }) => {
		const payload = await capturePayload(model, reasoning);

		expect(payload).toMatchObject(expected);
	});

	it.each([
		{
			format: "zai" as const,
			expected: { thinking: { type: "enabled" } },
			absent: ["reasoning_effort"],
		},
		{
			format: "deepseek" as const,
			expected: { thinking: { type: "enabled" } },
			absent: ["reasoning_effort"],
		},
		{
			format: "openrouter" as const,
			expected: {},
			absent: ["reasoning"],
		},
		{
			format: "together" as const,
			expected: { reasoning: { enabled: true } },
			absent: ["reasoning_effort"],
		},
		{
			format: "string-thinking" as const,
			expected: {},
			absent: ["thinking"],
		},
		{
			format: "openai" as const,
			expected: {},
			absent: ["reasoning_effort"],
		},
	])("does not send a null-mapped effort for $format", async ({ format, expected, absent }) => {
		const model = {
			id: `explicit-null-${format}`,
			name: "Explicit null map",
			api: "openai-completions",
			provider: "local",
			baseUrl: "http://localhost:8000/v1",
			reasoning: true,
			thinkingLevelMap: { high: null },
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 8192,
			compat: { thinkingFormat: format, supportsReasoningEffort: true },
		} satisfies Model<"openai-completions">;

		const payload = await captureDirectPayload(model, "high");
		expect(payload).toMatchObject(expected);
		for (const field of absent) {
			expect(payload).not.toHaveProperty(field);
		}
	});

	it("preserves map-less GPT-5.6 Sol's existing effort behavior", async () => {
		const model = {
			id: "gpt-5.6-sol",
			name: "GPT-5.6 Sol",
			api: "openai-completions",
			provider: "quotio-openai",
			baseUrl: "http://localhost:8000/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 650000,
			maxTokens: 128000,
			compat: { thinkingFormat: "openai", supportsReasoningEffort: true },
		} satisfies Model<"openai-completions">;

		expect(await captureDirectPayload(model, "minimal")).toMatchObject({ reasoning_effort: "minimal" });
		expect(await captureDirectPayload(model, "off")).toMatchObject({ reasoning_effort: "off" });
	});

	it("uses Ollama's none off sentinel and clamps max to its highest supported wire tier", async () => {
		const model = {
			id: "qwen3",
			name: "Qwen3",
			api: "openai-completions",
			provider: "ollama",
			baseUrl: "http://localhost:11434/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 8192,
		} satisfies Model<"openai-completions">;

		expect(await capturePayload(model)).toMatchObject({ reasoning_effort: "none" });
		expect(await capturePayload(model, "max")).toMatchObject({ reasoning_effort: "high" });
	});

	it("does not send OpenRouter's none sentinel under the Kimi K3 fallback ladder", async () => {
		const model = withoutCatalogLadder(getOpenAICompletionsModel("openrouter", "moonshotai/kimi-k3"));

		const payload = await capturePayload(model);

		expect(payload.reasoning).toBeUndefined();
	});

	it("does not send OpenRouter's none sentinel to a model the catalog marks reasoning-mandatory", async () => {
		const model = getOpenRouterDeepSeekReasoner();

		const payload = await capturePayload(model);

		expect(model.thinkingLevelMap?.off).toBeNull();
		expect(payload.reasoning).toBeUndefined();
	});
});
