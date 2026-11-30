import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../src/types.ts";
import {
	isContextOverflow,
	isCursorPayloadResourceExhausted,
	isCursorQuotaResourceExhausted,
	isCursorZeroTokenResourceExhausted,
	isRecoverableLength,
} from "../src/utils/overflow.ts";

function createErrorMessage(errorMessage: string, provider = "ollama"): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider,
		model: "qwen3.5:35b",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				total: 0,
			},
		},
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
	};
}

type OverflowMessageCase = [label: string, errorMessage: string, contextWindow: number | undefined, provider?: string];

describe("isContextOverflow", () => {
	// oh-my-openagent#10792: inspect the final request, not the sum of SDK requests.
	it.each([
		["stop", 352_000, 200, false],
		["stop", 600_001, 200, true],
		["length", 600_000, 0, true],
		["length", 352_000, 0, false],
	] as const)("classifies %s with request input %i and output %i", (stopReason, input, output, expected) => {
		const message = createErrorMessage("", "anthropic-subscription");
		message.stopReason = stopReason;
		Object.assign(message.usage, {
			input: 702_000,
			output: 300,
			totalTokens: 702_300,
			contextUsage: { input, output },
		});
		expect(isContextOverflow(message, 600_000)).toBe(expected);
	});

	it.each<OverflowMessageCase>([
		[
			"the local context exhaustion guard before any provider call",
			"Context window exhausted: the conversation is estimated at 995154 of 1000000 tokens, leaving fewer than 1024 tokens for a response. Compact the conversation, enable auto-compaction, or start a new session before retrying.",
			1000000,
		],
		[
			"the anthropic-subscription cold-seed budget refusal before the re-send is dispatched",
			"The conversation is too long to resend (about 1119185 tokens, limit 1000000). Compacting it and retrying.",
			1000000,
		],
		[
			"explicit Ollama prompt-too-long errors",
			"400 `prompt too long; exceeded max context length by 100918 tokens`",
			32768,
		],
		// Regression for #9805.
		["z.ai prompt-too-long errors", '400 {"code":"1261","message":"Prompt too long"}', 1048576, "zai"],
		// Regression for #10208.
		[
			"z.ai CN endpoint prompt-exceeds-max-length errors",
			'400 {"code":"1261","message":"Prompt exceeds max length"}',
			1048576,
			"zai",
		],
		[
			"Together AI context length errors",
			"400 The input (516368 tokens) is longer than the model's context length (262144 tokens).",
			262144,
		],
		[
			"LiteLLM-wrapped OpenAI maximum context length errors",
			"Error: 503 litellm.ServiceUnavailableError: litellm.MidStreamFallbackError: litellm.APIConnectionError: APIConnectionError: OpenAIException - Requested token count exceeds the model's maximum context length of 131072 tokens.",
			131072,
		],
		[
			"OpenAI-compatible parenthesized maximum context length errors",
			"Error: 400 Input length (265330) exceeds model's maximum context length (262144).",
			262144,
		],
		["OpenAI exceeds the model's context window wording", "Your input exceeds the model's context window", undefined],
		[
			"OpenAI exceeds this model's context window wording",
			"Your input exceeds this model's context window",
			undefined,
		],
		["OpenAI exceeds the context window wording", "Your input exceeds the context window of this model", undefined],
		[
			"OpenRouter Poolside maximum allowed input length errors",
			"Provider returned error: Input length 131393 exceeds the maximum allowed input length of 131040 tokens.",
			131072,
		],
		[
			"DS4 configured context size errors",
			"400 Prompt has 256468 tokens, but the configured context size is 256000 tokens",
			256000,
		],
		[
			"DS4 configured context size errors with comma-grouped counts",
			"Prompt has 5,958,968 tokens, but the configured context size is 256,000 tokens",
			256000,
		],
		// Real gateway rejections captured 2026-08-16: a compaction summarization request whose HTTP body exceeded
		// the provider/gateway limit. These are byte-size overflows, the same class as Anthropic's request_too_large,
		// and must route into input-shrinking recovery, not a terminal error.
		[
			"gateway 413 body-size rejections (OpenAI style) as byte-size overflow",
			'413: {"message":"Request body too large","type":"invalid_request_error","code":"body_too_large"}',
			200000,
		],
		[
			"gateway 413 body-size rejections (AI SDK style) as byte-size overflow",
			'413: {"message":"Request Entity Too Large","type":"AI_APICallError","param":{"error":"Request Entity Too Large","statusCode":413,"name":"AI_APICallError","message":"Request Entity Too Large","isRetryable":false,"type":"AI_APICallError"}}',
			200000,
		],
		["gateway 413 body-size rejections (RFC wording) as byte-size overflow", "413 Payload Too Large", 200000],
		[
			"kiro-lb local payload guards (Anthropic route, bytes)",
			'400 {"type":"error","error":{"type":"invalid_request_error","message":"Request payload is 1095225 bytes, over the 1085435 byte limit Kiro accepts. Shorten the conversation or send fewer tools."}}',
			666667,
		],
		[
			"kiro-lb local payload guards (OpenAI route, tokens)",
			'400 {"detail":"Request payload is 800001 tokens, over the 800000 token limit Kiro accepts."}',
			666667,
		],
		[
			"Kiro upstream context overflow enhanced by kiro-lb",
			'400 {"error":{"type":"kiro_api_error","message":"Model context limit reached. Conversation size exceeds model capacity."}}',
			666667,
		],
	])("detects %s", (_label, errorMessage, contextWindow, provider) => {
		expect(isContextOverflow(createErrorMessage(errorMessage, provider), contextWindow)).toBe(true);
	});

	it.each<OverflowMessageCase>([
		[
			"malformed Kiro-like payload-size prose (doubled comma)",
			"Request payload is 1,,225 bytes, over the 1,085 byte limit Kiro accepts.",
			undefined,
		],
		[
			"comma-grouped Kiro-like payload-size prose",
			"Request payload is 1,225 bytes, over the 1,085 byte limit Kiro accepts.",
			undefined,
		],
		[
			"unrelated payload-trim prose",
			"Payload 1095225 bytes exceeds the 1085435 byte limit; AUTO_TRIM_PAYLOAD is disabled",
			undefined,
		],
		["another provider's payload-size prose", "Another provider reports payload size exceeded.", undefined],
		["zero-token resource_exhausted errors", "Connect error resource_exhausted: quota exceeded", 200_000],
		["generic non-overflow Ollama errors", "500 `model runner crashed unexpectedly`", 32768],
		// Bedrock returns this for HTTP 429 rate limiting, NOT context overflow.
		// formatBedrockError uses a human-readable prefix for ThrottlingException.
		[
			"Bedrock throttling 'Too many tokens'",
			"Throttling error: Too many tokens, please wait before trying again.",
			200000,
		],
		["Bedrock service unavailable", "Service unavailable: The service is temporarily unavailable.", 200000],
		["generic rate limit errors", "Rate limit exceeded, please retry after 30 seconds.", 200000],
		["HTTP 429 style errors", "Too many requests. Please slow down.", 200000],
		["tokens-per-minute rate limits", "Too many tokens per minute for this model. Retry in 20s", 200000],
		[
			"exceeds-the-limit tokens-per-minute messages",
			"This request exceeds the limit of 30000 tokens per minute",
			200000,
		],
	])("does not treat %s as overflow", (_label, errorMessage, contextWindow) => {
		expect(isContextOverflow(createErrorMessage(errorMessage), contextWindow)).toBe(false);
	});

	it("does not treat tiny token-bearing resource_exhausted usage as context overflow", () => {
		const message = createErrorMessage("Connect error resource_exhausted");
		message.usage.output = 12;
		message.usage.totalTokens = 12;
		expect(isContextOverflow(message, 200_000)).toBe(false);
	});

	it("treats token-bearing resource_exhausted usage near the context window as overflow", () => {
		const message = createErrorMessage("gRPC error 8: resource_exhausted");
		message.usage.totalTokens = 600_000;
		expect(isContextOverflow(message, 1_048_576)).toBe(true);
	});

	it("preserves legacy token-bearing resource_exhausted overflow detection without a context window", () => {
		const message = createErrorMessage("Connect error resource_exhausted");
		message.usage.totalTokens = 12;
		expect(isContextOverflow(message)).toBe(true);
	});

	it("identifies Cursor usage-pool exhaustion below half the context window", () => {
		const message = createErrorMessage("Connect error resource_exhausted: Error", "cursor");
		message.usage.totalTokens = 178_626;
		expect(isContextOverflow(message, 1_048_576)).toBe(false);
		expect(isCursorQuotaResourceExhausted(message, 1_048_576)).toBe(true);
	});

	it("does not identify Cursor context overflow as usage-pool exhaustion", () => {
		const message = createErrorMessage("Connect error resource_exhausted: Error", "cursor");
		message.usage.totalTokens = 600_000;
		expect(isCursorQuotaResourceExhausted(message, 1_048_576)).toBe(false);
	});

	it("does not identify zero-token or non-resource-exhausted errors as usage-pool exhaustion", () => {
		const zeroToken = createErrorMessage("Connect error resource_exhausted: Error", "cursor");
		const nonResourceExhausted = createErrorMessage("Connect error unavailable", "cursor");
		expect(isCursorQuotaResourceExhausted(zeroToken, 1_048_576)).toBe(false);
		expect(isCursorQuotaResourceExhausted(nonResourceExhausted, 1_048_576)).toBe(false);
	});

	it("does not read another provider's resource_exhausted limit as a Cursor overflow, re-mint or usage-pool signature (senpi#2660)", () => {
		const devinLimit =
			"Devin stream error resource_exhausted: Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 9 minutes (at 16:56 UTC).";
		const zeroToken = createErrorMessage(devinLimit, "devin");
		const tokenBearing = createErrorMessage(devinLimit, "devin");
		tokenBearing.usage.totalTokens = 178_626;
		expect(isCursorZeroTokenResourceExhausted(zeroToken)).toBe(false);
		expect(isCursorPayloadResourceExhausted(zeroToken, 0)).toBe(false);
		expect(isCursorQuotaResourceExhausted(tokenBearing, 1_048_576)).toBe(false);
		expect(isCursorZeroTokenResourceExhausted(createErrorMessage(devinLimit, "cursor"))).toBe(true);
	});

	it("only treats bodyless 400 and 413 errors as overflow for Cerebras", () => {
		// Regression for #9482.
		for (const errorMessage of ["400 status code (no body)", "413 status code (no body)"]) {
			expect(isContextOverflow(createErrorMessage(errorMessage, "cerebras"), 131072)).toBe(true);
			expect(isContextOverflow(createErrorMessage(errorMessage, "opencode-go"), 1000000)).toBe(false);
		}
	});

	it.each([
		["TPM quota wording", "TPM limit exceeded: too many tokens"],
		["RPM quota wording", "RPM limit exceeded: too many tokens"],
		["quota exceeded", "Quota exceeded: too many tokens in the last minute"],
		["retry-after token quota wording", "Too many tokens. Retry after 10 seconds"],
		["HTTP 429 prefixes", "429 Too many tokens"],
		["status code 429", "Request failed with status code 429: too many tokens"],
		["overloaded errors", "The model is overloaded. Too many tokens."],
	])("does not treat %s as overflow even with overflow-looking phrasing", (_label, errorMessage) => {
		// given
		const message = createErrorMessage(errorMessage);

		// when
		const overflow = isContextOverflow(message, 200000);

		// then
		expect(overflow).toBe(false);
	});

	function createLengthStopMessage(options: {
		input: number;
		cacheRead: number;
		output: number;
		cacheWrite?: number;
		api?: AssistantMessage["api"];
		provider?: string;
		model?: string;
	}): AssistantMessage {
		const cacheWrite = options.cacheWrite ?? 0;
		return {
			role: "assistant",
			content: [],
			api: options.api ?? "openai-completions",
			provider: options.provider ?? "test-provider",
			model: options.model ?? "test-model",
			usage: {
				input: options.input,
				output: options.output,
				cacheRead: options.cacheRead,
				cacheWrite,
				totalTokens: options.input + options.cacheRead + cacheWrite + options.output,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "length",
			timestamp: Date.now(),
		};
	}

	it("detects Xiaomi-style overflow (length stop with zero output and filled context)", () => {
		const message = createLengthStopMessage({
			input: 58,
			cacheRead: 1048512,
			output: 0,
			provider: "xiaomi",
			model: "mimo-v2.5-pro",
		});
		expect(isContextOverflow(message, 1048576)).toBe(true);
	});

	it("treats a length stop below the desired output limit as recoverable", () => {
		const message = createLengthStopMessage({
			input: 3,
			cacheRead: 253584,
			cacheWrite: 25554,
			output: 16,
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.6-sol",
		});
		expect(isRecoverableLength(message, 128000)).toBe(true);
	});

	it("does not recover a length stop that reached the desired output limit", () => {
		const message = createLengthStopMessage({ input: 4062, cacheRead: 0, output: 1024 });
		expect(isRecoverableLength(message, 1024)).toBe(false);
	});

	it.each([
		[{ input: 1_000, output: 16 }, true],
		[{ input: 1_000, output: 1_024 }, false],
		[null, false],
	] as const)("uses request output for length recovery when available", (contextUsage, expected) => {
		const message = createLengthStopMessage({ input: 2_000, cacheRead: 0, output: 2_048 });
		Object.assign(message.usage, { contextUsage });
		expect(isRecoverableLength(message, 1_024)).toBe(expected);
	});

	it("falls back to message output for a result-only length stop with unknown context usage", () => {
		const message = createLengthStopMessage({ input: 2_000, cacheRead: 0, output: 16 });
		Object.assign(message.usage, { contextUsage: null });
		expect(isRecoverableLength(message, 1_024)).toBe(true);
	});

	it("treats zero-output length stops as recoverable without context metadata", () => {
		const message = createLengthStopMessage({ input: 100, cacheRead: 0, output: 0 });
		expect(isRecoverableLength(message, 128000)).toBe(true);
	});

	it("does not treat normal length stops with output as context overflow", () => {
		const message = createLengthStopMessage({ input: 1000, cacheRead: 0, output: 4096 });
		expect(isContextOverflow(message, 200000)).toBe(false);
	});

	it("does not treat zero-output length stops far below context as context overflow", () => {
		const message = createLengthStopMessage({ input: 100, cacheRead: 0, output: 0 });
		expect(isContextOverflow(message, 200000)).toBe(false);
	});
});
