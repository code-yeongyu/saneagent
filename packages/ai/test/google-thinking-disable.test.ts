import { describe, expect, it } from "vitest";
import { usesGoogleThinkingLevel } from "../src/api/google-shared.ts";
import { streamSimple } from "../src/compat.ts";
import type { Api, Context, Model, SimpleStreamOptions } from "../src/types.ts";
import { catalogModel } from "./catalog-models.ts";
import { getLiveEnvApiKey, OPENROUTER_LIVE_TEST_FLAG } from "./live-api-gates.ts";

type SimpleOptionsWithExtras = SimpleStreamOptions & Record<string, unknown>;
const openRouterApiKey = getLiveEnvApiKey("OPENROUTER_API_KEY", OPENROUTER_LIVE_TEST_FLAG);

type GoogleApi = "google-generative-ai" | "google-vertex";

const budgetGemini = () =>
	catalogModel(
		"google",
		"google-generative-ai",
		(model) => model.reasoning && model.id.startsWith("gemini-") && !usesGoogleThinkingLevel(model),
		"budget-controlled Gemini",
	);

/**
 * Vertex no longer lists a budget-controlled Gemini; a models.json row of that family still takes the budget
 * path, and the control is chosen from the id, so a Vertex row renamed to that family stands in.
 */
function vertexBudgetGemini(): Model<"google-vertex"> {
	const { thinkingLevelMap: _levelMap, ...vertexRow } = minimalLevelGemini("google-vertex", "google-vertex");
	return { ...vertexRow, id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" };
}

function minimalLevelGemini<TApi extends GoogleApi>(provider: "google" | "google-vertex", api: TApi): Model<TApi> {
	return catalogModel(
		provider,
		api,
		(model) => usesGoogleThinkingLevel(model) && model.thinkingLevelMap?.minimal === "minimal",
		"thinkingLevel control with a minimal tier",
	);
}

interface RunResult {
	thinkingEventCount: number;
	thinkingCharCount: number;
	text: string;
	outputTokens: number;
	contentTypes: string[];
}

interface DisableExpectations {
	requestOptions?: SimpleOptionsWithExtras;
	minPongs?: number;
	maxOutputTokens?: number;
}

function makeContext(): Context {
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

async function runWithoutReasoning<TApi extends Api>(
	model: Model<TApi>,
	options: SimpleOptionsWithExtras = {},
): Promise<RunResult> {
	const s = streamSimple(model, makeContext(), {
		maxTokens: 160,
		temperature: 0,
		...options,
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
		outputTokens: response.usage.output,
		contentTypes: response.content.map((block) => block.type),
	};
}

async function expectThinkingDisabledE2E<TApi extends Api>(model: Model<TApi>, expectations: DisableExpectations = {}) {
	const result = await runWithoutReasoning(model, expectations.requestOptions);

	expect(result.thinkingEventCount).toBe(0);
	expect(result.thinkingCharCount).toBe(0);
	expect(result.contentTypes).not.toContain("thinking");
	expect(countPongs(result.text)).toBeGreaterThanOrEqual(expectations.minPongs ?? 35);
	if (expectations.maxOutputTokens !== undefined) {
		expect(result.outputTokens).toBeLessThan(expectations.maxOutputTokens);
	}
}

describe.skipIf(!process.env.ANTHROPIC_API_KEY)("Anthropic thinking disable E2E", () => {
	it("disables thinking for budget-based reasoning models", { retry: 2, timeout: 30000 }, async () => {
		await expectThinkingDisabledE2E(
			catalogModel(
				"anthropic",
				"anthropic-messages",
				(model) => model.reasoning && model.compat?.forceAdaptiveThinking !== true,
				"budget (non-adaptive) thinking",
			),
			{
				requestOptions: { maxTokens: 320, temperature: 0 },
			},
		);
	});

	it("disables thinking for adaptive reasoning models", { retry: 2, timeout: 30000 }, async () => {
		await expectThinkingDisabledE2E(
			catalogModel(
				"anthropic",
				"anthropic-messages",
				(model) =>
					model.compat?.forceAdaptiveThinking === true &&
					model.compat.supportsDisabledThinking !== false &&
					model.compat.supportsMidConvoEffort !== true,
				"adaptive thinking that can be disabled",
			),
			{
				requestOptions: { maxTokens: 320, temperature: 0 },
			},
		);
	});
});

describe.skipIf(!process.env.GEMINI_API_KEY)("Google thinking disable E2E", () => {
	it("disables thinking for budget-controlled Gemini", { retry: 2, timeout: 30000 }, async () => {
		await expectThinkingDisabledE2E(budgetGemini());
	});

	it("disables thinking for level-controlled Gemini", { retry: 2, timeout: 30000 }, async () => {
		await expectThinkingDisabledE2E(minimalLevelGemini("google", "google-generative-ai"));
	});

	it(
		"does not error when thinking is off for Gemini without a minimal tier",
		{ retry: 2, timeout: 30000 },
		async () => {
			const lowFloorModel = catalogModel(
				"google",
				"google-generative-ai",
				(model) => usesGoogleThinkingLevel(model) && model.thinkingLevelMap?.minimal === null,
				"thinkingLevel control without a minimal tier",
			);
			await expectThinkingDisabledE2E(lowFloorModel, {
				requestOptions: { maxTokens: 512 },
				minPongs: 20,
			});
		},
	);
});

describe("Google Vertex thinking disable E2E", () => {
	const vertexProject = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
	const vertexLocation = process.env.GOOGLE_CLOUD_LOCATION;
	const vertexApiKey = process.env.GOOGLE_CLOUD_API_KEY;
	const vertexOptions = vertexApiKey
		? ({ apiKey: vertexApiKey } satisfies SimpleOptionsWithExtras)
		: vertexProject && vertexLocation
			? ({ project: vertexProject, location: vertexLocation } satisfies SimpleOptionsWithExtras)
			: undefined;

	it.skipIf(!vertexOptions)(
		"disables thinking for budget-controlled Gemini",
		{ retry: 2, timeout: 30000 },
		async () => {
			await expectThinkingDisabledE2E(vertexBudgetGemini(), {
				requestOptions: vertexOptions,
			});
		},
	);

	it.skipIf(!vertexOptions)(
		"disables thinking for level-controlled Gemini",
		{ retry: 2, timeout: 30000 },
		async () => {
			await expectThinkingDisabledE2E(minimalLevelGemini("google-vertex", "google-vertex"), {
				requestOptions: vertexOptions,
			});
		},
	);
});

describe.skipIf(!process.env.OPENAI_API_KEY)("OpenAI thinking disable E2E", () => {
	it("disables thinking for Responses reasoning models", { retry: 2, timeout: 30000 }, async () => {
		await expectThinkingDisabledE2E(
			catalogModel("openai", "openai-responses", (model) => model.reasoning, "reasoning"),
			{
				requestOptions: { temperature: undefined },
			},
		);
	});
});

describe.skipIf(!openRouterApiKey)("OpenRouter thinking disable E2E", () => {
	it("disables thinking for Qwen reasoning models", { retry: 2, timeout: 30000 }, async () => {
		const qwenModel = catalogModel(
			"openrouter",
			"openai-completions",
			(model) => model.reasoning && model.id.startsWith("qwen/"),
			"a reasoning Qwen model",
		);
		await expectThinkingDisabledE2E(qwenModel, {
			maxOutputTokens: 100,
		});
	});
});
