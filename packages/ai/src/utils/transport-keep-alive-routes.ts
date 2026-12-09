import type { Api, Model } from "../types.ts";

/**
 * Routes whose servers send bytes while the model is still thinking: Anthropic `ping` events, OpenAI SSE comments,
 * Codex SSE. On these, a connection that delivers nothing at all is dead, so the transport-silence bound may end the
 * attempt early (senpi#4608). An OpenAI-compatible gateway on another host may be legitimately silent before its
 * first token, so it keeps only the long stream-start bound.
 */
export function sendsTransportKeepAlives(model: Pick<Model<Api>, "api" | "baseUrl">): boolean {
	switch (model.api) {
		case "anthropic-messages":
		case "openai-codex-responses":
			return true;
		case "openai-responses":
		case "openai-completions":
			return isNativeOpenAIHost(model.baseUrl);
		default:
			return false;
	}
}

function isNativeOpenAIHost(baseUrl: string | undefined): boolean {
	if (!baseUrl) return true;
	try {
		const { hostname } = new URL(baseUrl);
		return hostname === "api.openai.com" || hostname.endsWith(".api.openai.com");
	} catch {
		return false;
	}
}
