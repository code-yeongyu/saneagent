import type { Api, Model } from "@earendil-works/pi-ai";
import { catalogModel } from "../../../ai/test/catalog-model.ts";
import { getSupportedThinkingLevels } from "../../src/core/thinking-levels.ts";

type ThinkingLevel = ReturnType<typeof getSupportedThinkingLevels>[number];

// The clamp follows the levels a model advertises, so each case picks a catalog model by that level set
// rather than by an id the catalog refresh can drop (senpi#2584).
const offers = (model: Model<Api>, ...levels: ThinkingLevel[]) =>
	levels.every((level) => getSupportedThinkingLevels(model).includes(level));
const lacks = (model: Model<Api>, ...levels: ThinkingLevel[]) =>
	!levels.some((level) => getSupportedThinkingLevels(model).includes(level));

export const anthropicHighCeiling = () =>
	catalogModel("anthropic", "anthropic-messages", (model) => offers(model, "high") && lacks(model, "xhigh", "max"));
export const anthropicXhighAndMax = () =>
	catalogModel("anthropic", "anthropic-messages", (model) => offers(model, "off", "xhigh", "max"));
export const anthropicAlwaysOnXhighAndMax = () =>
	catalogModel("anthropic", "anthropic-messages", (model) => offers(model, "xhigh", "max") && lacks(model, "off"));
export const anthropicLegacyMax = () =>
	catalogModel("anthropic", "anthropic-messages", (model) => offers(model, "max") && lacks(model, "xhigh"));
export const openaiXhighCeiling = () =>
	catalogModel("openai", "openai-responses", (model) => offers(model, "off", "xhigh") && lacks(model, "max"));
export const openaiAlwaysOnXhighCeiling = () =>
	catalogModel("openai", "openai-responses", (model) => offers(model, "xhigh") && lacks(model, "off", "max"));
