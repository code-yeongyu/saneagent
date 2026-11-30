import { describe, expect, it, vi } from "vitest";
import { getModels, streamSimple } from "../src/compat.ts";
import { getSupportedThinkingLevels } from "../src/models.ts";
import type { ThinkingLevel } from "../src/types.ts";
import { findEnvKeys } from "../src/env-api-keys.ts";

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: () => {
					const stream = {
						async *[Symbol.asyncIterator]() {
							yield {
								choices: [{ delta: {}, finish_reason: "stop" }],
								usage: {
									prompt_tokens: 1,
									completion_tokens: 1,
									prompt_tokens_details: { cached_tokens: 0 },
									completion_tokens_details: { reasoning_tokens: 0 },
								},
							};
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}

	return { default: FakeOpenAI };
});

const INDIVIDUAL_TEXT_MODELS = [
	"deepseek-v4-flash-0731",
	"deepseek-v4-pro",
	"deepseek-v4-pro-0813",
	"glm-5.2",
	"qwen3.6-flash",
	"qwen3.7-max",
	"qwen3.7-plus",
	"qwen3.8-flash",
	"qwen3.8-max",
];

const IMAGE_MODELS = ["qwen-image-2.0", "qwen-image-2.0-pro", "wan2.7-image", "wan2.7-image-pro"];

const QWEN_TOKEN_PLAN_PROVIDERS = ["qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual"] as const;

// Every reasoning row the plans ship, so a model the daily refresh adds or retires is covered without editing a list.
const QWEN_REASONING_CASES = QWEN_TOKEN_PLAN_PROVIDERS.flatMap((provider) =>
	getModels(provider)
		.filter((model) => model.reasoning)
		.map((model) => ({ provider, modelId: model.id, model })),
);

// Every effort level a reasoning row advertises, with the reasoning_effort value its ladder maps that level to.
const QWEN_EFFORT_CASES = QWEN_REASONING_CASES.flatMap(({ provider, modelId, model }) => {
	const ladder = model.thinkingLevelMap;
	if (!ladder) return [];
	return getSupportedThinkingLevels(model).flatMap((level) => {
		const effort = ladder[level];
		return level !== "off" && typeof effort === "string" ? [{ provider, modelId, model, level, effort }] : [];
	});
});

async function capturePayload(model: (typeof QWEN_REASONING_CASES)[number]["model"], reasoning: ThinkingLevel) {
	let payload: unknown;
	await streamSimple(
		model,
		{ messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] },
		{
			apiKey: "test",
			reasoning,
			onPayload: (params) => {
				payload = params;
			},
		},
	).result();
	return payload;
}

describe("Qwen Token Plan models", () => {
	// #9021
	it("exposes exactly the documented Individual text models", () => {
		const modelIds = getModels("qwen-token-plan-individual")
			.map((model) => model.id)
			.sort();

		expect(modelIds).toEqual([...INDIVIDUAL_TEXT_MODELS].sort());
	});

	it("reuses the international Token Plan environment variable", () => {
		expect(findEnvKeys("qwen-token-plan-individual", { QWEN_TOKEN_PLAN_API_KEY: "test" })).toEqual([
			"QWEN_TOKEN_PLAN_API_KEY",
		]);
	});

	// The Individual plan is a narrower view of the international Token Plan source.
	it("exposes every Individual model on the international plan", () => {
		const internationalIds = getModels("qwen-token-plan").map((model) => model.id);
		for (const { id } of getModels("qwen-token-plan-individual")) {
			expect(internationalIds, `qwen-token-plan should include ${id}`).toContain(id);
		}
	});

	it.each(["qwen-token-plan", "qwen-token-plan-cn"] as const)("omits image models from %s", (provider) => {
		const modelIds = getModels(provider).map((model) => model.id);
		expect(modelIds.length).toBeGreaterThan(0);
		for (const excluded of IMAGE_MODELS) {
			expect(modelIds, `${provider} should not include ${excluded}`).not.toContain(excluded);
		}
	});

	it("ships reasoning models with effort ladders on every plan", () => {
		for (const provider of QWEN_TOKEN_PLAN_PROVIDERS) {
			expect(
				QWEN_EFFORT_CASES.some((testCase) => testCase.provider === provider),
				provider,
			).toBe(true);
		}
	});

	// docs: https://modelstudio.console.alibabacloud.com/ap-southeast-1?tab=api&commonbuy=1#/api/?type=model&url=3016807
	it.each(QWEN_REASONING_CASES)("sends Qwen thinking fields for $provider/$modelId", async ({ model }) => {
		const payload = await capturePayload(model, "high");

		expect(payload).toHaveProperty("enable_thinking", true);
		expect(payload).not.toHaveProperty("thinking");
	});

	it.each(QWEN_EFFORT_CASES)(
		"sends reasoning_effort $effort for $provider/$modelId at $level",
		async ({ model, level, effort }) => {
			const payload = await capturePayload(model, level);

			expect(payload).toHaveProperty("enable_thinking", true);
			expect(payload).toHaveProperty("reasoning_effort", effort);
			expect(payload).not.toHaveProperty("thinking");
		},
	);

	it.each(QWEN_TOKEN_PLAN_PROVIDERS)("omits retired qwen3.8-max-preview on %s", (provider) => {
		const modelIds = getModels(provider).map((model) => model.id);
		expect(modelIds).not.toContain("qwen3.8-max-preview");
	});
});
