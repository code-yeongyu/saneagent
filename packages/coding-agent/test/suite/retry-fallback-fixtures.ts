import type { Api, Model } from "@earendil-works/pi-ai";
import { catalogModel } from "../../../ai/test/catalog-model.ts";
import { getSupportedThinkingLevels } from "../../src/core/thinking-levels.ts";

// Fallback selectors resolve by provider and id, so the fixtures keep the ids the selectors name but take
// every other field from a catalog row picked by shape: the catalog refresh can drop the ids (senpi#2584).
const optionalReasoning = (model: Model<Api>) =>
	(["off", "high"] as const).every((level) => getSupportedThinkingLevels(model).includes(level));

export const gpt54: Model<"openai-responses"> = {
	...catalogModel("openai", "openai-responses", optionalReasoning),
	id: "gpt-5.4",
	name: "GPT-5.4",
};

export const sonnet45: Model<"anthropic-messages"> = {
	...catalogModel("anthropic", "anthropic-messages", optionalReasoning),
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
};
