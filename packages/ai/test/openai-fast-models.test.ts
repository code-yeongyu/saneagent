import { describe, expect, it } from "vitest";
import {
	CHATGPT_SUBSCRIPTION_PRIORITY_TIER_MODEL_IDS,
	OPENAI_PRIORITY_TIER_MODEL_IDS,
} from "../scripts/openai-priority-tier.ts";
import { getModel, getModels } from "../src/compat.ts";

/**
 * `-fast` catalog variants mirror OpenAI Priority processing: same upstream model,
 * `serviceTier: "priority"` requested by default. Eligibility is the generator's priority-tier policy
 * (the OpenAI pricing page "Priority pricing" table); a policy id the refreshed catalog no longer ships
 * simply has no base row to clone. Entries keep base cost rates because the openai-responses adapter
 * applies the service-tier cost multiplier at usage-accounting time (doubling here would double-count).
 */
const PRIORITY_TIERS = [
	["openai", OPENAI_PRIORITY_TIER_MODEL_IDS],
	["chatgpt-subscription", CHATGPT_SUBSCRIPTION_PRIORITY_TIER_MODEL_IDS],
] as const;

const GPT_56_SOL_MODEL_IDS = ["gpt-5.6-sol", "gpt-5.6-sol-fast"] as const;
const GPT_6_ASTRA_MODEL_IDS = ["gpt-6-astra", "gpt-6-astra-fast"] as const;
const GPT_6_ASTRA_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
} as const;

const NON_PRIORITY_MODEL_IDS = [
	"gpt-5-pro",
	"gpt-5.2-pro",
	"gpt-5.4-pro",
	"gpt-5.5-pro",
	"gpt-5.4-nano",
	"gpt-5.3-codex",
	"gpt-5.3-codex-spark",
	"gpt-5-chat-latest",
	"gpt-5.2-chat-latest",
	"gpt-5.3-chat-latest",
	"o1",
	"o1-pro",
	"o3-mini",
	"o3-pro",
	"gpt-realtime-2.1",
] as const;

describe("OpenAI -fast priority-tier catalog variants", () => {
	it.each([
		["GPT-5.6 Sol", GPT_56_SOL_MODEL_IDS, 650_000],
		["GPT-6 Astra", GPT_6_ASTRA_MODEL_IDS, 600_000],
	] as const)("defaults %s variants to the flagship context window", (_family, modelIds, contextWindow) => {
		for (const provider of ["openai", "chatgpt-subscription"] as const) {
			for (const id of modelIds) {
				const model = getModel(provider, id);
				expect(model, `${provider}/${id} should exist`).toBeDefined();
				expect(model!.contextWindow, `${provider}/${id}`).toBe(contextWindow);
			}
		}
	});

	it("uses the canonical GPT-6 Astra reasoning ladder across OpenAI-family catalogs", () => {
		for (const provider of ["openai", "chatgpt-subscription", "azure-openai-responses"] as const) {
			for (const id of provider === "azure-openai-responses" ? (["gpt-6-astra"] as const) : GPT_6_ASTRA_MODEL_IDS) {
				const model =
					provider === "azure-openai-responses" ? getModel(provider, "gpt-6-astra") : getModel(provider, id);
				expect(model, `${provider}/${id} should exist`).toBeDefined();
				expect(model!.thinkingLevelMap, `${provider}/${id}`).toEqual(GPT_6_ASTRA_THINKING_LEVEL_MAP);
			}
		}
	});

	it("ships a -fast variant for every priority-eligible model in the catalog", () => {
		for (const [provider, eligible] of PRIORITY_TIERS) {
			const catalogIds = getModels(provider).map((model) => model.id);
			const bases = catalogIds.filter((id) => eligible.has(id));
			expect(bases.length, `${provider} ships a priority-eligible model`).toBeGreaterThan(0);
			for (const id of bases) {
				expect(catalogIds, `${provider}/${id}-fast should exist`).toContain(`${id}-fast`);
			}
		}
	});

	it("clones the base model with upstreamModelId, priority tier, and base cost rates", () => {
		for (const [provider, eligible] of PRIORITY_TIERS) {
			const catalog = getModels(provider);
			for (const base of catalog.filter((model) => eligible.has(model.id))) {
				const fast = catalog.find((model) => model.id === `${base.id}-fast`);
				expect(fast, `${provider}/${base.id}-fast should exist`).toBeDefined();
				expect(fast!.name).toBe(`${base.name} Fast`);
				expect(fast!.upstreamModelId).toBe(base.id);
				expect(fast!.serviceTier).toBe("priority");
				expect(fast!.api).toBe(base.api);
				expect(fast!.provider).toBe(provider);
				expect(fast!.baseUrl).toBe(base.baseUrl);
				expect(fast!.reasoning).toBe(base.reasoning);
				expect(fast!.input).toEqual(base.input);
				expect(fast!.contextWindow).toBe(base.contextWindow);
				expect(fast!.maxTokens).toBe(base.maxTokens);
				expect(fast!.thinkingLevelMap).toEqual(base.thinkingLevelMap);
				expect(fast!.compat).toEqual(base.compat);
				expect(fast!.cost).toEqual(base.cost);
			}
		}
	});

	it("does not ship -fast variants for models without priority processing", () => {
		const catalogIds = getModels("openai").map((model) => model.id);
		for (const id of NON_PRIORITY_MODEL_IDS) {
			expect(catalogIds, `${id}-fast must not exist`).not.toContain(`${id}-fast`);
		}
	});

	it("does not recurse (-fast-fast) and keeps variants out of azure", () => {
		const catalogIds = getModels("openai").map((model) => model.id);
		expect(catalogIds.some((id) => id.endsWith("-fast-fast"))).toBe(false);
		expect(getModels("azure-openai-responses").some((model) => model.id.endsWith("-fast"))).toBe(false);
	});
});
