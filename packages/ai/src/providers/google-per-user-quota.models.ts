/**
 * Models served on the Google per-user quota route (Google AI Ultra plan). The route has no model list endpoint,
 * so Google's partner docs fix this list. Usage draws on the plan's shared monthly allowance: no per-token cost.
 * Thinking levels per the partner docs; \`null\` marks a level a model does not accept.
 */

import type { Model, ThinkingLevelMap } from "../types.ts";

export const GOOGLE_PER_USER_QUOTA_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

const UP_TO_XHIGH: ThinkingLevelMap = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null };
const UP_TO_HIGH: ThinkingLevelMap = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null };
const MINIMAL_TO_HIGH: ThinkingLevelMap = {
	off: null,
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
	max: null,
};

const MODELS: readonly { id: string; name: string; thinkingLevelMap: ThinkingLevelMap }[] = [
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", thinkingLevelMap: UP_TO_XHIGH },
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevelMap: UP_TO_XHIGH },
	{ id: "gemini-4-carbon", name: "Gemini 4 Carbon", thinkingLevelMap: UP_TO_HIGH },
	{ id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", thinkingLevelMap: MINIMAL_TO_HIGH },
];

/** The plan's models, each sending the host app's \`<product>/<version>\` User-Agent that Google identifies apps by. */
export function googlePerUserQuotaModels(userAgent: string): Model<"google-interactions">[] {
	return MODELS.map(({ id, name, thinkingLevelMap }) => ({
		id,
		name,
		api: "google-interactions",
		provider: "google-per-user-quota",
		baseUrl: GOOGLE_PER_USER_QUOTA_BASE_URL,
		reasoning: true,
		thinkingLevelMap,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		headers: { "User-Agent": userAgent },
	}));
}
