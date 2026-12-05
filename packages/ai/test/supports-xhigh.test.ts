import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { clampThinkingLevel, getModel, getSupportedThinkingLevels, supportsMax, supportsXhigh } from "../src/compat.ts";
import type { Model } from "../src/model.ts";
import { opencodeGoProvider } from "../src/providers/opencode-go.ts";
import type { Api, ModelThinkingLevel } from "../src/types.ts";
import {
	FIXTURE_MAX_MODEL_ID,
	FIXTURE_NO_MAX_MODEL_ID,
	installMaxEffortFixtureCatalog,
} from "./fixture-model-catalog.ts";
import { catalogModel } from "./catalog-models.ts";

type ThinkingLevelMap = NonNullable<Model<Api>["thinkingLevelMap"]>;

const PRO_LEVEL_MAP: ThinkingLevelMap = {
	off: null,
	minimal: null,
	low: null,
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

// Generated-catalog models are picked by the thinking-level metadata each case exercises, not by id,
// so the daily catalog refresh can retire ids without breaking the suite (senpi#2584).
const mapIs = (expected: ThinkingLevelMap) => (model: Model<Api>) =>
	isDeepStrictEqual(model.thinkingLevelMap, expected);

const anthropic = (where: (model: Model<"anthropic-messages">) => boolean, need: string) =>
	catalogModel("anthropic", "anthropic-messages", where, need);
const adaptive = (model: Model<"anthropic-messages">) => model.compat?.forceAdaptiveThinking === true;
const maxOnlyAdaptive = (family: string) =>
	anthropic(
		(m) =>
			m.id.includes(family) &&
			adaptive(m) &&
			m.thinkingLevelMap?.max === "max" &&
			m.thinkingLevelMap.xhigh === undefined,
		`adaptive ${family} without native xhigh`,
	);
const managedEffort = (family: string) =>
	anthropic(
		(m) =>
			m.id.includes(family) &&
			m.compat?.supportsMidConvoEffort === true &&
			m.compat.supportsDisabledThinking === false &&
			m.thinkingLevelMap?.low === "low",
		`managed-effort ${family}`,
	);

installMaxEffortFixtureCatalog();

/** A custom-provider model with no thinkingLevelMap unless supplied in overrides. */
function maplessModel<TApi extends Api>(api: TApi, id: string, overrides: Partial<Model<TApi>> = {}): Model<TApi> {
	return {
		id,
		name: id,
		api,
		provider: "codex-lb",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	};
}

describe("getSupportedThinkingLevels", () => {
	it.each<[title: string, model: Model<Api>, includes: ModelThinkingLevel[], excludes: ModelThinkingLevel[]]>([
		[
			"includes max but not xhigh for an adaptive Opus without native xhigh (Opus 4.6)",
			maxOnlyAdaptive("opus"),
			["max"],
			["xhigh"],
		],
		[
			"includes xhigh and max for a native-xhigh Opus (Opus 4.7/4.8)",
			anthropic(
				(m) =>
					m.id.includes("opus") &&
					adaptive(m) &&
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					!("off" in m.thinkingLevelMap),
				"native-xhigh Opus",
			),
			["xhigh", "max"],
			[],
		],
		[
			"includes xhigh and max for a native-xhigh Opus with off vetoed in its map (Opus 5)",
			anthropic(
				(m) =>
					m.id.includes("opus") &&
					adaptive(m) &&
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					m.thinkingLevelMap.off === null &&
					m.thinkingLevelMap.low === undefined,
				"native-xhigh Opus vetoing off",
			),
			["xhigh", "max"],
			[],
		],
		[
			"includes max but not xhigh for an adaptive Sonnet without native xhigh (Sonnet 4.6)",
			maxOnlyAdaptive("sonnet"),
			["max"],
			["xhigh"],
		],
		[
			"includes xhigh and max for a native-xhigh Sonnet (Sonnet 5)",
			anthropic(
				(m) =>
					m.id.includes("sonnet") &&
					adaptive(m) &&
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					m.thinkingLevelMap.low === undefined,
				"native-xhigh Sonnet",
			),
			["xhigh", "max"],
			[],
		],
		// Fable 5 rejects `thinking.type: "disabled"`, but "off" is still a real user choice:
		// the Messages provider pins the cheapest effort instead of sending a thinking block.
		[
			"includes off, xhigh and max for a model that rejects disabled thinking without vetoing off (Fable 5)",
			anthropic(
				(m) =>
					m.compat?.supportsDisabledThinking === false &&
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					!("off" in m.thinkingLevelMap),
				"disabled-thinking-rejecting model with off left open",
			),
			["xhigh", "max", "off"],
			[],
		],
		[
			"does not include xhigh or max for a model on budget-based thinking (Sonnet 4.5)",
			anthropic(
				(m) => m.reasoning && m.thinkingLevelMap === undefined && m.compat?.forceAdaptiveThinking === undefined,
				"reasoning model on budget-based thinking",
			),
			[],
			["xhigh", "max"],
		],
		[
			"includes max but not xhigh for an OpenRouter Opus with xhigh vetoed (anthropic-messages API)",
			catalogModel(
				"openrouter",
				"anthropic-messages",
				(m) =>
					m.id.includes("claude-opus") && m.thinkingLevelMap?.max === "max" && m.thinkingLevelMap.xhigh === null,
				"Opus with max and xhigh vetoed",
			),
			["max"],
			["xhigh"],
		],
		[
			"includes xhigh and max for a Bedrock global Claude Opus with native xhigh",
			catalogModel(
				"amazon-bedrock",
				"bedrock-converse-stream",
				(m) =>
					m.id.startsWith("global.anthropic.claude-opus") &&
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					!("off" in m.thinkingLevelMap),
				"global Opus with native xhigh",
			),
			["xhigh", "max"],
			[],
		],
		[
			"includes xhigh and max but not off for a Bedrock global Claude Fable",
			catalogModel(
				"amazon-bedrock",
				"bedrock-converse-stream",
				(m) =>
					m.id.startsWith("global.anthropic.claude-fable") &&
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					m.thinkingLevelMap.off === null,
				"global Fable vetoing off",
			),
			["xhigh", "max"],
			["off"],
		],
	])("%s", (_title, model, includes, excludes) => {
		expect(model).toBeDefined();
		const levels = getSupportedThinkingLevels(model);
		for (const level of includes) expect(levels).toContain(level);
		for (const level of excludes) expect(levels).not.toContain(level);
	});

	// Managed-effort Claude 5.5 models (always-on effort, per-message effort) share one price structure:
	// output 5x input, cache reads 1/20 of input, cache writes 1.25x input.
	it.each([
		["Opus", "opus", {}],
		["Sonnet", "sonnet", { supportsTemperature: false }],
	] as const)(
		"includes a managed-effort Claude %s with its always-on effort levels and official pricing",
		(_name, family, extraCompat) => {
			const model = managedEffort(family);
			expect(model).toMatchObject({
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				compat: {
					forceAdaptiveThinking: true,
					supportsMidConvoEffort: true,
					supportsMidConvoSystemMessages: true,
					supportsMidConvoToolChanges: true,
					...extraCompat,
				},
			});
			expect(model.cost.input).toBeGreaterThan(0);
			expect(model.cost).toMatchObject({
				output: model.cost.input * 5,
				cacheRead: model.cost.input / 20,
				cacheWrite: model.cost.input * 1.25,
			});
			expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh", "max"]);
		},
	);

	it.each([
		"gpt-5.5",
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
		"gpt-6-astra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-6.1-sol",
	] as const)("includes xhigh for openai-codex %s models", (modelId) => {
		const model = getModel("chatgpt-subscription", modelId);
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toContain("xhigh");
	});

	it.each(["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] as const)(
		"includes xhigh and max for OpenAI %s models",
		(modelId) => {
			const model = getModel("openai", modelId);
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model!)).toEqual([
				"off",
				"minimal",
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			]);
		},
	);

	// The fork GPT-6 ladder has no minimal effort (gpt-6-family-catalog.test.ts).
	it.each(["gpt-6-sol", "gpt-6-luna"] as const)(
		"includes xhigh and max without minimal for OpenAI %s models",
		(modelId) => {
			const model = getModel("openai", modelId);
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model!)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
		},
	);

	// OpenAI and Codex reject reasoning.effort "none" for GPT-6.1 Sol.
	it("does not support off for GPT-6.1 Sol", () => {
		const expected = {
			openai: ["low", "medium", "high", "xhigh", "max"],
			"azure-openai-responses": ["low", "medium", "high", "xhigh", "max"],
			"chatgpt-subscription": ["low", "medium", "high", "xhigh", "max"],
		} as const;
		for (const [provider, levels] of Object.entries(expected)) {
			const model = getModel(provider as keyof typeof expected, "gpt-6.1-sol");
			expect(model).toBeDefined();
			expect(getSupportedThinkingLevels(model!)).toEqual(levels);
			expect(model!.thinkingLevelMap?.off).toBeNull();
		}
	});

	it.each([
		// Fork budgets: Sol 400k, Luna 922k; 6.1 Sol is 400k on the API and 500k on subscription (#3150).
		["gpt-6-sol", { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, 400000],
		["gpt-6-luna", { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, 922000],
		["gpt-6.1-sol", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, 400000],
	] as const)("includes official metadata for OpenAI and Codex %s", (modelId, cost, contextWindow) => {
		for (const provider of ["openai", "chatgpt-subscription"] as const) {
			const model = getModel(provider, modelId);
			expect(model).toMatchObject({
				input: ["text", "image"],
				cost: {
					...cost,
					tiers: [
						{
							inputTokensAbove: 272000,
							input: cost.input * 2,
							output: cost.output * 1.5,
							cacheRead: cost.cacheRead * 2,
							cacheWrite: cost.cacheWrite * 2,
						},
					],
				},
				contextWindow: provider === "chatgpt-subscription" && modelId === "gpt-6.1-sol" ? 500000 : contextWindow,
				maxTokens: 128000,
				compat: {
					supportsAdditionalTools: true,
					supportsMidConvoSystemMessages: true,
					supportsOpenAIGrammarTools: true,
					supportsToolSearch: true,
				},
			});
		}
	});

	it.each<[title: string, model: Model<Api>, levels: ModelThinkingLevel[]]>([
		[
			"includes only medium/high/xhigh for an OpenAI Pro model",
			catalogModel("openai", "openai-responses", mapIs(PRO_LEVEL_MAP), "medium/high/xhigh-only map"),
			["medium", "high", "xhigh"],
		],
		[
			"includes only medium/high/xhigh for an OpenRouter OpenAI Pro model",
			catalogModel(
				"openrouter",
				"openai-completions",
				(m) => m.id.startsWith("openai/") && mapIs(PRO_LEVEL_MAP)(m),
				"OpenAI model with a medium/high/xhigh-only map",
			),
			["medium", "high", "xhigh"],
		],
		[
			"includes low/high/max plus off for a DeepSeek-provider model that leaves off open",
			catalogModel(
				"deepseek",
				"openai-completions",
				(m) =>
					m.thinkingLevelMap?.low === "low" && m.thinkingLevelMap.max === "max" && !("off" in m.thinkingLevelMap),
				"low/high/max with off left open",
			),
			["off", "low", "high", "max"],
		],
		[
			"preserves low/high/max metadata for a DeepSeek model on OpenRouter",
			catalogModel(
				"openrouter",
				"openai-completions",
				(m) =>
					m.id.startsWith("deepseek/") &&
					m.thinkingLevelMap?.low === "low" &&
					m.thinkingLevelMap.max === "max" &&
					m.thinkingLevelMap.off === "none",
				"DeepSeek with low/high/max",
			),
			["off", "low", "high", "max"],
		],
		[
			"preserves low/high/max metadata for a DeepSeek model on opencode-go",
			catalogModel(
				"opencode-go",
				"openai-completions",
				(m) =>
					m.id.startsWith("deepseek") &&
					m.thinkingLevelMap?.low === "low" &&
					m.thinkingLevelMap.max === "max" &&
					m.thinkingLevelMap.off === null,
				"DeepSeek with low/high/max and off vetoed",
			),
			["low", "high", "max"],
		],
		["includes only low, high, max for Kimi Coding K3", getModel("kimi-coding", "k3"), ["low", "high", "max"]],
		[
			"includes only high for an OpenCode model that vetoes every lower level (Grok Build)",
			catalogModel(
				"opencode",
				"openai-responses",
				mapIs({ off: null, minimal: null, low: null, medium: null }),
				"off..medium vetoed",
			),
			["high"],
		],
		[
			"includes only high/xhigh plus off for a DeepSeek model on OpenRouter",
			catalogModel(
				"openrouter",
				"openai-completions",
				(m) =>
					m.id.startsWith("deepseek/") &&
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					m.thinkingLevelMap.off === "none",
				"DeepSeek with high/xhigh",
			),
			["off", "high", "xhigh"],
		],
		[
			"includes xhigh but not off or max for an xAI model",
			catalogModel(
				"xai",
				"openai-responses",
				(m) =>
					m.thinkingLevelMap?.xhigh === "xhigh" &&
					m.thinkingLevelMap.max === null &&
					m.thinkingLevelMap.off === null,
				"xhigh with off and max vetoed",
			),
			["low", "medium", "high", "xhigh"],
		],
	])("%s", (_title, model, levels) => {
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model)).toEqual(levels);
	});

	it("maps an opencode-go model served over Google Generative AI to its low/medium/high thinking levels", () => {
		const model = opencodeGoProvider()
			.getModels()
			.find((candidate) => candidate.api === "google-generative-ai");
		expect(model).toBeDefined();
		expect(getSupportedThinkingLevels(model!)).toEqual(["low", "medium", "high"]);
	});

	it.each(["moonshotai", "moonshotai-cn"] as const)(
		"excludes thinking off for a %s Kimi model that vetoes only off (Kimi K2.7 Code)",
		(provider) => {
			const model = catalogModel(provider, "openai-completions", mapIs({ off: null }), "only off vetoed");
			expect(getSupportedThinkingLevels(model)).toEqual(["minimal", "low", "medium", "high"]);
		},
	);

	it.each(["moonshotai", "moonshotai-cn"] as const)(
		"uses the verified effort options for a %s Kimi K3-class model",
		(provider) => {
			const model = catalogModel(
				provider,
				"openai-completions",
				(m) =>
					m.thinkingLevelMap?.low === "low" &&
					m.thinkingLevelMap.max === "max" &&
					m.thinkingLevelMap.medium === null,
				"low/high/max ladder",
			);
			expect(getSupportedThinkingLevels(model)).toEqual(["low", "high", "max"]);
		},
	);
});

describe("supportsXhigh tier detection for map-less models", () => {
	function maplessWithId(id: string) {
		const base = catalogModel("anthropic", "anthropic-messages");
		const { thinkingLevelMap: _thinkingLevelMap, ...rest } = base;
		return { ...rest, id };
	}

	it.each(["claude-opus-5", "claude-sonnet-5", "claude-fable-5", "gpt-5.6-sol"])(
		"detects the xhigh tier for map-less %s",
		(id) => {
			expect(supportsXhigh(maplessWithId(id))).toBe(true);
		},
	);

	it("still reports no xhigh tier for a map-less Sonnet 4.5", () => {
		expect(supportsXhigh(maplessWithId("claude-sonnet-4-5"))).toBe(false);
	});

	it("includes max for a map-less gpt-5.6-sol model", () => {
		expect(getSupportedThinkingLevels({ ...maplessWithId("gpt-5.6-sol"), api: "openai-responses" })).toContain("max");
	});

	it("does not derive max when an exact-id fixture catalog entry omits it", () => {
		expect(
			getSupportedThinkingLevels({ ...maplessWithId(FIXTURE_NO_MAX_MODEL_ID), api: "openai-responses" }),
		).not.toContain("max");
	});
});

describe("supportsMax tier detection for map-less models", () => {
	it("derives max support for a custom map-less model from injected catalog metadata", () => {
		const model = maplessModel("openai-completions", FIXTURE_MAX_MODEL_ID);

		expect(supportsMax(model)).toBe(true);
		expect(clampThinkingLevel(model, "max")).toBe("max");
		expect(clampThinkingLevel(model, "xhigh")).toBe("max");
	});

	it("does not grant max to an unknown custom map-less model", () => {
		const model = maplessModel("openai-completions", "unknown-reasoning-model");

		expect(supportsMax(model)).toBe(false);
		expect(clampThinkingLevel(model, "max")).toBe("high");
	});

	it("keeps valid discovered efforts authoritative over a fixture catalog max", () => {
		const model = maplessModel("openai-completions", FIXTURE_MAX_MODEL_ID, {
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null },
		});

		expect(supportsMax(model)).toBe(false);
		expect(clampThinkingLevel(model, "max")).toBe("high");
	});

	it.each(["openai-responses", "azure-openai-responses", "openai-codex-responses", "openai-completions"] as const)(
		"infers max for a map-less gpt-5.6-sol model on %s",
		(api) => {
			const model = maplessModel(api, "gpt-5.6-sol");
			expect(supportsMax(model)).toBe(true);
			expect(getSupportedThinkingLevels(model)).toContain("max");
		},
	);

	it.each(["gpt-5.6-sol-fast", "openai/gpt-5.6-sol"])("infers max for the map-less Sol variant %s", (id) => {
		expect(supportsMax(maplessModel("openai-responses", id))).toBe(true);
	});

	it.each(["gpt-5.6-solar", "gpt-5.6-solaris", "my-gpt-5.6-sol", "xgpt-5.6-sol", "legacy-gpt-5.6-solstice"])(
		"rejects %s",
		(id) => {
			expect(supportsMax(maplessModel("openai-responses", id))).toBe(false);
		},
	);

	it.each([
		["my-gpt-5.60", false, false],
		["notopus-5ive", false, false],
		["opus-50", false, false],
		["not-sonnet-500", false, false],
		["xgpt-5.2y", false, false],
		["gpt-5.6-solar", false, false],
		["GPT-5.6-SOL", true, true],
		["openai/gpt-5.6-sol", true, true],
		["quotio-openai/gpt-5.6-sol-fast", true, true],
	] as const)("matches model-family boundaries for %s", (id, xhigh, max) => {
		const model = maplessModel("openai-responses", id);
		expect(supportsXhigh(model)).toBe(xhigh);
		expect(supportsMax(model)).toBe(max);
	});

	it("does not apply the OpenAI floor to a namespaced Sol variant on a non-OpenAI-compatible api", () => {
		expect(supportsMax(maplessModel("anthropic-messages", "custom/gpt-5.6-sol-preview-2099"))).toBe(false);
	});

	it.each(["custom/gpt-5.6-terra", "custom/gpt-5.6-luna", "gpt-5.6", "gpt-5.5", "upstage/solar-pro-3"])(
		"does not infer max for an uncataloged map-less %s model",
		(id) => {
			expect(supportsMax(maplessModel("openai-responses", id))).toBe(false);
		},
	);

	it("does not infer max for a map-less non-reasoning gpt-5.6-sol model", () => {
		expect(supportsMax(maplessModel("openai-responses", "gpt-5.6-sol", { reasoning: false }))).toBe(false);
	});

	it("treats an empty thinking-level map as authoritative", () => {
		const model = maplessModel("openai-responses", "gpt-5.6-sol", { thinkingLevelMap: {} });
		expect(supportsXhigh(model)).toBe(false);
		expect(supportsMax(model)).toBe(false);
		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).not.toContain("max");
	});

	it("honors an explicit max veto on gpt-5.6-sol", () => {
		const model = maplessModel("openai-responses", "gpt-5.6-sol", { thinkingLevelMap: { max: null } });
		expect(supportsXhigh(model)).toBe(false);
		expect(supportsMax(model)).toBe(false);
		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).not.toContain("max");
	});

	it("treats a map omitting max as authoritative for gpt-5.6-sol", () => {
		const model = maplessModel("openai-responses", "gpt-5.6-sol", { thinkingLevelMap: { xhigh: "xhigh" } });
		expect(supportsMax(model)).toBe(false);
		expect(getSupportedThinkingLevels(model)).not.toContain("max");
		expect(getSupportedThinkingLevels(model)).toContain("xhigh");
	});

	it("treats a map omitting xhigh as authoritative for gpt-5.6-sol", () => {
		const model = maplessModel("openai-responses", "gpt-5.6-sol", { thinkingLevelMap: { max: "max" } });
		expect(supportsXhigh(model)).toBe(false);
		expect(supportsMax(model)).toBe(true);
		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
		expect(getSupportedThinkingLevels(model)).toContain("max");
	});

	it("keeps the existing GPT and Claude id lists as a floor", () => {
		expect(supportsMax(maplessModel("openai-responses", "custom/gpt-5.6-sol-preview-2099"))).toBe(true);
		expect(supportsMax(maplessModel("anthropic-messages", "custom/claude-opus-4-7-preview-2099"))).toBe(true);
	});

	it.each(["claude-opus-4-8", "claude-opus-5", "claude-sonnet-5", "claude-fable-5"])(
		"keeps inferring max for map-less Anthropic %s",
		(id) => {
			expect(supportsMax(maplessModel("anthropic-messages", id))).toBe(true);
		},
	);
});
