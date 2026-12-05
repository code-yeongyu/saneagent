import type { AssistantMessage } from "../types.ts";

/**
 * Regex patterns to detect context overflow errors from different providers.
 *
 * These patterns match error messages returned when the input exceeds
 * the model's context window.
 *
 * Provider-specific patterns (with example error messages):
 *
 * - Anthropic: "prompt is too long: 213462 tokens > 200000 maximum"
 * - Anthropic: "413 {\"error\":{\"type\":\"request_too_large\",\"message\":\"Request exceeds the maximum size\"}}"
 * - OpenAI: "Your input exceeds the context window of this model"
 * - OpenAI: "Your input exceeds the model's context window" / "exceeds this model's context window"
 * - OpenAI/LiteLLM: "Requested token count exceeds the model's maximum context length of 131072 tokens"
 * - OpenAI-compatible: "Input length (265330) exceeds model's maximum context length (262144)."
 * - Google: "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)"
 * - xAI: "This model's maximum prompt length is 131072 but the request contains 537812 tokens"
 * - Groq: "Please reduce the length of the messages or completion"
 * - OpenRouter: "This endpoint's maximum context length is X tokens. However, you requested about Y tokens"
 * - OpenRouter/Poolside: "Input length X exceeds the maximum allowed input length of Y tokens."
 * - Together AI: "The input (X tokens) is longer than the model's context length (Y tokens)."
 * - llama.cpp: "the request exceeds the available context size, try increasing it"
 * - LM Studio: "tokens to keep from the initial prompt is greater than the context length"
 * - GitHub Copilot: "prompt token count of X exceeds the limit of Y"
 * - MiniMax: "invalid params, context window exceeds limit"
 * - Kimi For Coding: "Your request exceeded model token limit: X (requested: Y)"
 * - DS4: "Prompt has X tokens, but the configured context size is Y tokens"
 * - Cerebras: "400/413 status code (no body)"
 * - Gateways: "413 Request body too large" / "Request Entity Too Large" / "Payload Too Large" (byte-size overflow)
 * - kiro-lb gateways: "Request payload is 1095225 bytes, over the 1085435 byte limit Kiro accepts." / "Request payload is N tokens, over the M token limit Kiro accepts." (HTTP 400 local payload guard)
 * - Kiro upstream via kiro-lb: "Model context limit reached. Conversation size exceeds model capacity." (CONTENT_LENGTH_EXCEEDS_THRESHOLD token overflow)
 * - Mistral: "Prompt contains X tokens ... too large for model with Y maximum context length"
 * - z.ai: `{"code":"1261","message":"Prompt too long"}`, `{"code":"1261","message":"Prompt exceeds max length"}` (CN endpoint), or silent overflow via usage.input > contextWindow
 * - Xiaomi MiMo: Truncates input to fill contextWindow exactly, then returns finish_reason "length"
 *   with output=0 (no room left to generate). Detected via stopReason "length" + zero output +
 *   input filling the context window.
 * - DashScope/Qwen: "Range of input length should be [1, X]" (HTTP 400 invalid_parameter_error)
 * - Ollama: Some deployments truncate silently, others return errors like "prompt too long; exceeded max context length by X tokens"
 * - pi-ai pre-flight guard (api/context-room.ts): "Context window exhausted: the conversation is estimated at X of Y tokens, ..." - raised before any provider call
 * - anthropic-subscription cold-seed budget: "The conversation is too long to resend (about X tokens, limit Y). Compacting it and retrying." - raised before the re-send is dispatched
 */
const OVERFLOW_PATTERNS = [
	/^Context window exhausted: /, // pi-ai pre-flight guard: no answer room left, provider never called
	/^The conversation is too long to resend \(about \d+ tokens, limit \d+\)/, // anthropic-subscription cold-seed budget: re-send refused before dispatch
	/prompt (?:is )?too long/i, // Anthropic and z.ai token overflow
	/prompt exceeds max length/i, // z.ai CN endpoint token overflow
	/request_too_large/i, // Anthropic request byte-size overflow (HTTP 413)
	/input is too long for requested model/i, // Amazon Bedrock
	/exceeds (?:(?:the|this) )?(?:model'?s )?context window/i, // OpenAI (Completions & Responses API)
	/exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i, // OpenAI-compatible proxies (LiteLLM)
	/input token count.*exceeds the maximum/i, // Google (Gemini)
	/maximum prompt length is \d+/i, // xAI (Grok)
	/reduce the length of the messages/i, // Groq
	/maximum context length is \d+ tokens/i, // OpenRouter (most backends)
	/exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i, // OpenRouter/Poolside
	/input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i, // Together AI
	/model_max_prompt_tokens_exceeded|exceeds the limit of \d+/i, // GitHub Copilot
	/exceeds the available context size/i, // llama.cpp server
	/greater than the context length/i, // LM Studio
	/context window exceeds limit/i, // MiniMax
	/exceeded model token limit/i, // Kimi For Coding
	/too large for model with \d+ maximum context length/i, // Mistral
	/prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i, // DS4 server
	/model_context_window_exceeded/i, // z.ai non-standard finish_reason surfaced as error text
	/prompt too long; exceeded (?:max )?context length/i, // Ollama explicit overflow error
	/range of input length should be/i, // DashScope / Qwen Token Plan
	/context[_ ]length[_ ]exceeded/i, // Generic fallback
	/too many tokens/i, // Generic fallback
	/token limit exceeded/i, // Generic fallback
	/(?:request[ _])?(?:body|entity|payload)[_ ]too[_ ]large/i, // Gateway HTTP 413 byte-size rejections ("Request body too large", "Request Entity Too Large", "body_too_large", "Payload Too Large"). Substring-anchored by design (JSON bodies lack an adjacent status code); a non-context size rejection (e.g. an oversized image) can over-match, which costs one bounded shrink-retry, never a wedge.
	/Request payload is \d+ (?:bytes, over the \d+ byte|tokens, over the \d+ token) limit Kiro accepts\./, // kiro-lb local byte/token payload guard (HTTP 400; Anthropic uses invalid_request_error, OpenAI uses detail).
	/Model context limit reached\. Conversation size exceeds model capacity\./, // kiro-lb enhancement of Kiro CONTENT_LENGTH_EXCEEDS_THRESHOLD
];

const CEREBRAS_BODYLESS_OVERFLOW_PATTERN = /^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i;
const FIXED_OVERHEAD_OVERFLOW_PATTERN = /Fixed request overhead\b.*compaction cannot reduce it/i;

export function isNonRecoverableFixedOverheadOverflow(
	message: Pick<AssistantMessage, "stopReason" | "errorMessage">,
): boolean {
	return (
		message.stopReason === "error" &&
		typeof message.errorMessage === "string" &&
		FIXED_OVERHEAD_OVERFLOW_PATTERN.test(message.errorMessage)
	);
}

/**
 * Patterns that indicate non-overflow errors (e.g. rate limiting, server errors).
 * Error messages matching any of these are excluded from overflow detection
 * even if they also match an OVERFLOW_PATTERN.
 *
 * Example: Bedrock formats throttling errors as "ThrottlingException: Too many tokens,
 * please wait before trying again." which would match the /too many tokens/i overflow
 * pattern without this exclusion. Token-quota / TPM messages such as "Too many tokens
 * per minute" or "This request exceeds the limit of 30000 tokens per minute" similarly
 * match generic overflow fallbacks and must stay on the rate-limit path.
 */
const NON_OVERFLOW_PATTERNS = [
	/^(Throttling error|Service unavailable):/i, // AWS Bedrock non-overflow errors (human-readable prefixes from formatBedrockError)
	/rate limit/i, // Generic rate limiting
	/too many requests/i, // Generic HTTP 429 style
	/tokens per (?:min|minute|hour|day)/i, // Token-quota windows (TPM/TPH/TPD), not context size
	/\bTPM\b/i, // Tokens-per-minute abbreviation
	/\bRPM\b/i, // Requests-per-minute abbreviation
	/quota exceeded/i, // Provider quota, not context window
	/retry (?:after|in) \d/i, // Retry-after rate-limit wording
	/^429\b/, // HTTP 429 prefix
	/status code 429/i, // HTTP 429 mentioned mid-message
	/overloaded/i, // Provider capacity, not context size
];

/**
 * Cursor's api2.cursor.sh surfaces a context overflow as a bare gRPC
 * `resource_exhausted` end-stream — the same wording its backend uses for
 * quota and poisoned-conversation rejections. Token evidence disambiguates:
 * a request that already streamed or billed tokens overflowed mid-flight,
 * while a zero-token rejection is a quota/conversation failure that must stay
 * on the rate-limit path (the cursor client rotates the conversation id for
 * those and retry handling supplies the backoff).
 */
const RESOURCE_EXHAUSTED_PATTERN = /resource.?exhausted/i;

/**
 * Check if an assistant message represents a context overflow error.
 *
 * This handles three cases:
 * 1. Error-based overflow: Most providers return stopReason "error" with a
 *    specific error message pattern.
 * 2. Silent overflow: Some providers accept overflow requests and return
 *    successfully. For these, we check if usage.input exceeds the context window.
 * 3. Length-stop overflow: Xiaomi MiMo can return "length" with zero output when
 *    the input fills the context window.
 *
 * ## Reliability by Provider
 *
 * **Reliable detection (returns error with detectable message):**
 * - Anthropic: "prompt is too long: X tokens > Y maximum" or "request_too_large"
 * - OpenAI (Completions & Responses): "exceeds the context window", "exceeds the model's context window", "exceeds this model's context window", "exceeds the model's maximum context length of X tokens", or "exceeds model's maximum context length (X)"
 * - Google Gemini: "input token count exceeds the maximum"
 * - xAI (Grok): "maximum prompt length is X but request contains Y"
 * - Groq: "reduce the length of the messages"
 * - Cerebras: 400/413 status code (no body)
 * - Mistral: "Prompt contains X tokens ... too large for model with Y maximum context length"
 * - OpenRouter (most backends): "maximum context length is X tokens"
 * - OpenRouter/Poolside: "Input length X exceeds the maximum allowed input length of Y tokens."
 * - Together AI: "The input (X tokens) is longer than the model's context length (Y tokens)."
 * - llama.cpp: "exceeds the available context size"
 * - LM Studio: "greater than the context length"
 * - Kimi For Coding: "exceeded model token limit: X (requested: Y)"
 * - DS4: "Prompt has X tokens, but the configured context size is Y tokens"
 * - DashScope/Qwen: "Range of input length should be [1, X]"
 * - z.ai: "Prompt too long"
 *
 * **Unreliable detection:**
 * - z.ai: Sometimes accepts overflow silently (detectable via usage.input > contextWindow),
 *   sometimes returns rate limit errors. Pass contextWindow param to detect silent overflow.
 * - Xiaomi MiMo: Truncates input to fit contextWindow then returns stopReason "length" with
 *   output=0. Pass contextWindow param to detect via the "filled context + zero output" signal.
 * - Ollama: May truncate input silently for some setups, but may also return explicit
 *   overflow errors that match the patterns above. Silent truncation still cannot be
 *   detected here because we do not know the expected token count.
 *
 * ## Custom Providers
 *
 * If you've added custom models via settings.json, this function may not detect
 * overflow errors from those providers. To add support:
 *
 * 1. Send a request that exceeds the model's context window
 * 2. Check the errorMessage in the response
 * 3. Create a regex pattern that matches the error
 * 4. The pattern should be added to OVERFLOW_PATTERNS in this file, or
 *    check the errorMessage yourself before calling this function
 *
 * @param message - The assistant message to check
 * @param contextWindow - Optional context window size for detecting silent overflow (z.ai)
 * @returns true if the message indicates a context overflow
 */
export function isContextOverflow(message: AssistantMessage, contextWindow?: number): boolean {
	const contextInput =
		message.usage.contextUsage === undefined
			? message.usage.input + message.usage.cacheRead
			: (message.usage.contextUsage?.input ?? 0);
	const contextOutput =
		message.usage.contextUsage === undefined ? message.usage.output : (message.usage.contextUsage?.output ?? 0);
	// Case 1: Check error message patterns
	if (message.stopReason === "error" && message.errorMessage) {
		// Skip messages matching known non-overflow patterns (e.g. throttling / rate-limit)
		const isNonOverflow = NON_OVERFLOW_PATTERNS.some((p) => p.test(message.errorMessage!));
		if (!isNonOverflow) {
			if (OVERFLOW_PATTERNS.some((p) => p.test(message.errorMessage!))) {
				return true;
			}
			if (message.provider === "cerebras" && CEREBRAS_BODYLESS_OVERFLOW_PATTERN.test(message.errorMessage)) {
				return true;
			}
		}
		const usage = message.usage;
		const hasTokenEvidence =
			(usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite) > 0;
		if (
			!isNonOverflow &&
			hasTokenEvidence &&
			RESOURCE_EXHAUSTED_PATTERN.test(message.errorMessage) &&
			(contextWindow === undefined || contextWindow <= 0 || cursorZeroTokenCount(message) >= contextWindow * 0.5)
		) {
			return true;
		}
	}

	// Case 2: Silent overflow (z.ai style) - successful but usage exceeds context
	if (contextWindow && message.stopReason === "stop") {
		if (contextInput > contextWindow) {
			return true;
		}
	}

	// Case 3: Length-stop overflow (Xiaomi MiMo style) - server truncates oversized input
	// to fit the context window, leaving no room for output. Returns stopReason "length"
	// with output=0 and input+cacheRead filling the context window.
	if (contextWindow && message.stopReason === "length" && contextOutput === 0) {
		if (contextInput >= contextWindow * 0.99) {
			return true;
		}
	}

	return false;
}
/**
 * Check whether a length stop ended below the caller or model's intended output limit.
 * Such responses may be caused by context pressure or provider-side truncation, so callers
 * can make one bounded compact-and-retry attempt. `desiredMaxOutput` must be the original
 * limit before any context-based clamping.
 */
export function isRecoverableLength(message: AssistantMessage, desiredMaxOutput: number): boolean {
	// Unknown request context (`null`, e.g. a result-only subscription stop) falls back to the message output.
	const output = message.usage.contextUsage?.output ?? message.usage.output;
	return message.stopReason === "length" && desiredMaxOutput > 0 && output < desiredMaxOutput;
}

/**
 * Get the overflow patterns for testing purposes.
 */
export function getOverflowPatterns(): RegExp[] {
	return [...OVERFLOW_PATTERNS];
}

const CURSOR_PROVIDERS: ReadonlySet<string> = new Set(["cursor", "cursor-cli-oauth"]);

/**
 * The zero-token / quota `resource_exhausted` signatures below describe Cursor's backend only.
 * Other providers send `resource_exhausted` for their own rate and usage limits (senpi#2660), and
 * reading those as a Cursor payload overflow or re-mint skips the fallback chain.
 */
function isCursorProviderMessage(message: { provider?: string }): boolean {
	return message.provider === undefined || CURSOR_PROVIDERS.has(message.provider);
}

function cursorZeroTokenCount(message: {
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
}): number {
	const usage = message.usage;
	if (!usage) return 0;
	return (
		usage.totalTokens || (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
	);
}

export function isCursorPayloadResourceExhausted(
	message: {
		provider?: string;
		stopReason?: string;
		errorMessage?: string;
		usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
	},
	_estimateTokens: number,
): boolean {
	if (!isCursorProviderMessage(message)) return false;
	if (message.stopReason !== "error" || !/resource.?exhausted/i.test(message.errorMessage || "")) {
		return false;
	}
	return !(cursorZeroTokenCount(message) > 0);
}

/**
 * Detects Cursor's verified usage-pool exhaustion signature: a token-bearing
 * `resource_exhausted` error while the conversation is well below the model
 * context window.
 */
export function isCursorQuotaResourceExhausted(
	message: {
		provider?: string;
		stopReason?: string;
		errorMessage?: string;
		usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
	},
	contextWindow: number,
): boolean {
	const tokens = cursorZeroTokenCount(message);
	return (
		isCursorProviderMessage(message) &&
		message.stopReason === "error" &&
		RESOURCE_EXHAUSTED_PATTERN.test(message.errorMessage || "") &&
		contextWindow > 0 &&
		tokens > 0 &&
		tokens < contextWindow * 0.5
	);
}

export function isCursorZeroTokenResourceExhausted(message: {
	provider?: string;
	stopReason?: string;
	errorMessage?: string;
	usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
}): boolean {
	if (!isCursorProviderMessage(message)) return false;
	if (message.stopReason !== "error" || !/resource.?exhausted/i.test(message.errorMessage || "")) {
		return false;
	}
	return !(cursorZeroTokenCount(message) > 0);
}

export function shouldSkipProviderFallbackForCursorZeroRe(options: { sameModelRemint?: boolean } | undefined): boolean {
	return options?.sameModelRemint === true;
}

export function shouldRetryOverflowWithoutCompact(compacted: boolean, errorMessage: string): boolean {
	if (compacted) return false;
	return /Nothing to compact/i.test(errorMessage || "");
}

export function cursorOverflowCompactionSettings<T extends { keepRecentTokens?: number; restorationEnabled?: boolean }>(
	settings: T,
	provider: string | undefined,
	reason: string | undefined,
): T {
	if (reason !== "overflow") return settings;
	if (provider !== "cursor" && provider !== "cursor-cli-oauth") return settings;
	return { ...settings, keepRecentTokens: 0, restorationEnabled: false };
}
