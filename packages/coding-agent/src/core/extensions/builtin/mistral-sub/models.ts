import type { ProviderModelConfig } from "../../types.ts";

// The models Mistral's Vibe catalog served on 2026-12-06, by catalog id. The catalog is
// account-dependent (it carries partner models and plan variants), so this list is a snapshot:
// the live source is `GET https://api.mistral.ai/v1/model-catalog?surface=vibe-code`, the URL
// Vibe builds from its API base, which needs the account's credentials. Vibe caches that answer
// for 30 days under `<VIBE_HOME>/model_catalog_cache.json`, so a follow-up can refresh this list
// from the user's own Vibe home without handling the key here. Every model is declared text-only:
// the lane renders the transcript into one prompt, and images follow the existing vision
// delegation for text-only models.
function vibe(id: string, name: string, contextWindow: number): ProviderModelConfig {
	return {
		id,
		name,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 8_192,
	};
}

export const MISTRAL_SUB_MODELS: ProviderModelConfig[] = [
	vibe("mistral-large-4-0", "Mistral Large 4 (Vibe)", 1_048_576),
	vibe("mistral-medium-latest", "Mistral Medium 3.5 (Vibe)", 262_144),
	vibe("deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash (Vibe)", 1_048_576),
	vibe("zai-glm-5-3", "GLM 5.3 (Vibe)", 1_048_576),
	vibe("zai-glm-5-3-flash", "GLM 5.3 Flash (Vibe)", 1_048_576),
	vibe("zai-glm-5-3-flash-vibe-free", "GLM 5.3 Flash, Vibe free tier (Vibe)", 262_144),
];
