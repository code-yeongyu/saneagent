// OpenAI models with Priority processing support, per the OpenAI pricing page's
// Priority table. `-fast` catalog variants are generated for exactly this set.
export const OPENAI_PRIORITY_TIER_MODEL_IDS = new Set([
	"gpt-6.3-astra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6-astra",
	"gpt-6.1-sol",
	"gpt-6-sol",
	"gpt-6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"gpt-5.5",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.2",
	"gpt-5.1",
	"gpt-5",
	"gpt-5-mini",
	"gpt-4.1",
	"gpt-4.1-mini",
	"gpt-4.1-nano",
	"gpt-4o",
	"gpt-4o-2024-05-13",
	"gpt-4o-mini",
	"o3",
	"o4-mini",
]);

// Codex backend models eligible for Priority-tier -fast variants. Mirrors the
// OpenAI priority list but restricted to GPT-5.6 reasoning models that ship on
// the Codex Responses API; older Codex-only SKUs (gpt-5.3-codex-spark) are
// Priority-ineligible.
export const CHATGPT_SUBSCRIPTION_PRIORITY_TIER_MODEL_IDS = new Set([
	"gpt-6.3-astra",
	"gpt-6.2-astra",
	"gpt-6.2-sol",
	"gpt-6-astra",
	"gpt-6.1-sol",
	"gpt-6-sol",
	"gpt-6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
]);
