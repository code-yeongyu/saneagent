import type { Api, Model } from "@earendil-works/pi-ai";
import { getModels, getProviders } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import {
	type PromptPresetSettings,
	resolvePreset,
	resolvePresetName,
} from "../../src/core/extensions/builtin/prompt-preset/presets.ts";

function createModel(id: string, provider: string, api: Api = "openai-responses"): Model<Api> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

// apply_patch is gated to GPT ids, so a real Grok session carries edit/write instead.
const GROK_SESSION_TOOLS = ["read", "bash", "grep", "edit", "write"];

function hasGrok45CatalogSignal(model: Model<Api>): boolean {
	const searchable = `${model.id} ${model.name}`.toLowerCase().replace(/\s+/g, "-");
	// Keep in sync with presets.ts hasGrok45Signal — colon provider sep + compact grok45.
	return /(?:^|[/@:._-])grok(?:[._-]|p)?4(?:[._-]|p)?5(?:$|[/@._:-])/.test(searchable);
}

function getGrok45CatalogModels(): Model<Api>[] {
	return getProviders().flatMap((provider) => getModels(provider).filter(hasGrok45CatalogSignal));
}

describe("Grok 4.5 prompt preset", () => {
	it.each([
		"grok-4.5",
		"Grok 4.5",
		"xai/grok-4.5",
		"x-ai/grok-4.5",
		"xai:grok-4.5",
		"grok-4p5",
		"grok_4_5:thinking",
		"grok45",
		"Grok4.5",
		"grok-4.5-latest",
		"grok-4.5-thinking",
		"accounts/xai/models/grok-4.5",
	])("resolves %s to the grok-4.5 preset", (modelId) => {
		// given
		const settings: PromptPresetSettings = { promptPreset: "auto" };
		const model = createModel(modelId, "xai", "openai-responses");

		// when
		const preset = resolvePreset(model, settings, { selectedTools: [...GROK_SESSION_TOOLS] });

		// then
		expect(preset?.name).toBe("grok-4.5");
		// CEO / orchestrator role signals (full corePrompt rewrite, like gpt-5.6).
		// CEO passes the gpt-5.6 prompting guide to workers by spawning them
		// with --model gpt-5.6*, not by restating the doctrine in the CEO
		// prompt itself.
		// Shared sections are reused, not duplicated.
		expect(preset?.prompt).toContain("## File operations");
		// #1968: this preset used to demand apply_patch, which Grok can never activate.
		expect(preset?.prompt).not.toContain("apply_patch");
		expect(preset?.prompt).toContain("Use `edit` and `write` for ALL file edits");
		// Routing-line discipline preserved.
		// The full corePrompt is substantially larger than the old tuningSection.
		// Must NOT name a nonexistent task/subagent tool (senpi has no such tool).
	});

	it.each(["grok-4.3", "grok-4.20-0309-reasoning", "grok-3", "grok-code-fast-1", "some-grok-compatible-router"])(
		"does not route %s to the grok-4.5 preset",
		(modelId) => {
			// given
			const settings: PromptPresetSettings = { promptPreset: "auto" };
			const model = createModel(modelId, "xai", "openai-responses");

			// when
			const preset = resolvePreset(model, settings);

			// then
			expect(preset).toBeUndefined();
		},
	);

	it("returns grok-4.5 preset for every Grok 4.5 built-in catalog model", () => {
		// given
		const settings: PromptPresetSettings = { promptPreset: "auto" };
		const catalogModels = getGrok45CatalogModels();
		const catalogModelIds = catalogModels.map((model) => `${model.provider}/${model.id}`);

		// when
		const misses = catalogModels
			.filter((model) => resolvePresetName(model, settings) !== "grok-4.5")
			.map((model) => `${model.provider}/${model.id}`);

		// then
		expect(catalogModelIds).toEqual(
			expect.arrayContaining([
				"xai/grok-4.5",
				"opencode/grok-4.5",
				"openrouter/x-ai/grok-4.5",
				"vercel-ai-gateway/spacexai/grok-4.5",
			]),
		);
		expect(misses).toEqual([]);
	});
});

describe("Devin SWE-2 prompt preset", () => {
	it.each(["swe-2-medium", "swe-2-high", "swe-2-max", "devin/swe-2-medium", "devin/swe-2-high"])(
		"resolves %s to K3",
		(id) => {
			const preset = resolvePreset(createModel(id, "devin"), { promptPreset: "auto" });
			expect(preset?.name).toBe("kimi-k3");
		},
	);

	it.each(["swe-2", "swe-2-low", "swe-2-high-lite"])("does not route the unserved %s id", (id) => {
		expect(resolvePreset(createModel(id, "devin"), { promptPreset: "auto" })?.name).not.toBe("kimi-k3");
	});
});
