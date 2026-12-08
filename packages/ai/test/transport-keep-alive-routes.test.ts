import { describe, expect, it } from "vitest";
import { sendsTransportKeepAlives } from "../src/index.ts";

describe("sendsTransportKeepAlives (senpi#4608)", () => {
	it.each([
		{ api: "anthropic-messages", baseUrl: "https://api.anthropic.com", expected: true },
		{ api: "anthropic-messages", baseUrl: "https://relay.example/anthropic", expected: true },
		{ api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api", expected: true },
		{ api: "openai-responses", baseUrl: "https://api.openai.com/v1", expected: true },
		{ api: "openai-completions", baseUrl: "https://api.openai.com/v1", expected: true },
		{ api: "openai-completions", baseUrl: "https://us.api.openai.com/v1", expected: true },
		{ api: "openai-completions", baseUrl: "https://gateway.example/v1", expected: false },
		{ api: "openai-responses", baseUrl: "http://localhost:11434/v1", expected: false },
		{ api: "openai-completions", baseUrl: "not a url", expected: false },
		{ api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com", expected: false },
	] as const)("$api at $baseUrl -> $expected", ({ api, baseUrl, expected }) => {
		expect(sendsTransportKeepAlives({ api, baseUrl })).toBe(expected);
	});
});
