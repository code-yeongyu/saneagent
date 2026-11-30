import type { Model } from "../src/types.ts";
import { catalogModel } from "./catalog-model.ts";

export function hasCloudflareWorkersAICredentials(): boolean {
	return !!process.env.CLOUDFLARE_API_KEY && !!process.env.CLOUDFLARE_ACCOUNT_ID;
}

export function hasCloudflareAiGatewayCredentials(): boolean {
	return (
		!!process.env.CLOUDFLARE_API_KEY && !!process.env.CLOUDFLARE_ACCOUNT_ID && !!process.env.CLOUDFLARE_GATEWAY_ID
	);
}

/** A current Workers AI reasoning model; the live suites need one that thinks and calls tools, not a specific vendor id. */
export function workersAiReasoningModel(): Model<"openai-completions"> {
	return catalogModel("cloudflare-workers-ai", "openai-completions", (model) => model.reasoning);
}

/** A current Workers AI reasoning model reached through AI Gateway's /compat route. */
export function aiGatewayWorkersAiReasoningModel(): Model<"openai-completions"> {
	return catalogModel(
		"cloudflare-ai-gateway",
		"openai-completions",
		(model) => model.id.startsWith("workers-ai/") && model.reasoning,
	);
}
