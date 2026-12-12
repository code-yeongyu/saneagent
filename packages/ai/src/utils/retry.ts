import type { AssistantMessage } from "../types.ts";
import { siwcRecoveryFromDiagnostic } from "./provider-diagnostic-carrier.ts";

// Owned beside their classifier so retry stays a two-file entry graph. The stream
// wrapper's empty-response-errors entry re-exports these same terminal texts.
export const FORWARDED_EMPTY_RESPONSE_ERROR = "Model returned an empty response after streaming thinking";
export const FORWARDED_EMPTY_TOOL_USE_ERROR = "Model returned tool_use without a tool call after streaming thinking";

/**
 * Diagnostic type on a terminal assistant message whose request failed because an OAuth refresh failed
 * transiently (senpi#2893). Defined here, beside the classifier that reads it, so the retry entry graph
 * stays free of the OAuth error types.
 */
export const OAUTH_REFRESH_UNAVAILABLE_DIAGNOSTIC = "oauth_refresh_unavailable";

// A provider's support request id is opaque hex like `C6FD:AB660:AEB5548:6ABA4D81`.
// It can contain `429` or `500`, which message classifiers read as HTTP statuses,
// so every id is rendered behind this marker and removed before classification.
export const PROVIDER_REQUEST_ID_MARKER = "request id:";

const REQUEST_ID_SEGMENT = /request id: [^\s,;)]+/gi;

export function formatProviderRequestId(label: string, id: string): string {
	return `${label} ${PROVIDER_REQUEST_ID_MARKER} ${id}`;
}

export function stripProviderRequestIds(text: string): string {
	return text.replace(REQUEST_ID_SEGMENT, PROVIDER_REQUEST_ID_MARKER);
}

function buildProviderErrorPattern(patterns: readonly string[]): RegExp {
	return new RegExp(patterns.join("|"), "i");
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * OpenAI hard account-quota exhaustion (senpi#1969). The wire evidence is a 429
 * whose body is `{"type":"usage_limit_reached","message":"The usage limit has
 * been reached"}`; `usage_not_included` is the sibling entitlement code. The
 * account cannot serve more requests until its quota resets or its plan changes,
 * so every consumer treats the family as terminal. Declared once here and
 * consumed by both the non-retryable pattern below and the structured terminal
 * provider codes in `retry-profile/classifiers.ts`, so the two lists cannot
 * drift.
 */
export const USAGE_LIMIT_EXHAUSTION = {
	/** Structured error codes, as extracted into `providerCodes` failure facts. */
	codes: ["usage_limit_reached", "usage_not_included"],
	/** Message markers: the codes appear verbatim in bodies, plus the sentence. */
	markers: ["usage_limit_reached", "usage_not_included", "usage limit has been reached"],
} as const;

/**
 * Anthropic's rejection of a Claude subscription token used outside Claude Code (senpi#3259): a
 * 400 invalid_request_error reading "Third-party apps now draw from your extra usage, not your plan
 * limits. Add more at claude.ai/settings/usage and keep going." The request was billed to extra
 * usage instead of the plan, so every model on the same credential is refused the same way.
 */
export const ANTHROPIC_THIRD_PARTY_BILLING_MARKER = "Third-party apps now draw from your extra usage";

export function isAnthropicThirdPartyBillingMessage(errorMessage: string | undefined): boolean {
	return errorMessage?.toLowerCase().includes(ANTHROPIC_THIRD_PARTY_BILLING_MARKER.toLowerCase()) === true;
}

/**
 * Account quota, budget, credit, and billing exhaustion: the account cannot
 * serve more requests until the user pays or the quota resets. Shared by the
 * terminal classifier below and the fallback circuit breaker, so both recognise
 * the same exhaustion wording.
 */
const QUOTA_EXHAUSTION_PATTERNS = [
	// OpenCode Go/free-tier limits returned as 429 JSON error types by OpenCode's
	// Zen API. These are subscription/account limits, not transient throttles.
	"GoUsageLimitError",
	"FreeUsageLimitError",

	// OpenCode Go subscription-limit text asks users to enable available-balance
	// usage after rolling/weekly/monthly limits are reached.
	"Monthly usage limit reached",
	"available balance",

	// Generic quota/budget/billing exhaustion. `insufficient_quota` is OpenAI's
	// quota/billing error code; the other strings cover common gateway wording.
	"insufficient_quota",
	"out of budget",
	"quota exceeded",
	"billing",

	// Anthropic Console credit exhaustion: a 429 rate_limit_error whose details
	// carry error_code credits_required ("Usage credits are required for this
	// model."). The account is dead until the user buys credits or raises the
	// spend limit, so same-model retries can never recover it.
	"credits_required",
	"credits are required",

	// OpenAI hard account-quota exhaustion (senpi#1969): the 429 body carries
	// `usage_limit_reached` / "The usage limit has been reached", and the account
	// stays dead until its quota resets — every same-account retry is guaranteed
	// to fail, so the failure is terminal, not rate-limited.
	...USAGE_LIMIT_EXHAUSTION.markers,

	// Anthropic billing a subscription token as a third-party app (senpi#3259).
	escapeRegExp(ANTHROPIC_THIRD_PARTY_BILLING_MARKER),

	// Google per-user quota route (senpi#8485): the monthly allowance all plan models share is used up
	// until it resets, so neither a retry nor another plan model can serve the request.
	"Monthly Google AI Ultra plan allowance reached",
] as const;

const QUOTA_EXHAUSTION_PATTERN = buildProviderErrorPattern(QUOTA_EXHAUSTION_PATTERNS);

/**
 * Quota markers that prove a spent account on their own. The bare `billing`
 * substring is deliberately excluded: senpi#4632 shows a gateway 503 whose body
 * merely mentions a billing lookup ("resolve Billing Scope: ... dial tcp: i/o
 * timeout") — a dependency failure, not a spent account — and the substring
 * also matches inside the code token `workspace_billing_scope_unavailable`.
 */
const STRONG_QUOTA_EXHAUSTION_PATTERN = buildProviderErrorPattern(
	QUOTA_EXHAUSTION_PATTERNS.filter((pattern) => pattern !== "billing"),
);

/**
 * Transient server-side evidence that gates bare billing prose (senpi#4632):
 * a 5xx status token in the message, or the OpenAI-envelope `server_error`
 * type. A genuine quota refusal carries an explicit code (insufficient_quota,
 * usage_limit_reached, credits_required, ...) and keeps its verdict via the
 * strong pattern above, whatever status wraps it.
 */
const TRANSIENT_SERVER_SIGNAL_PATTERN =
	/(?:^|[^0-9])(?:500|502|503|504|520|522|524)(?:[^0-9]|$)|"type"\s*:\s*"server_error"/i;

/**
 * Google per-user quota route (senpi#8485): Google answers a per-minute burst limit with "Quota exceeded for quota
 * metric ...PerMinute", which would read as a spent account. The route's classifier appends this marker to such a
 * 429, and it outranks every quota and terminal pattern: the request is retryable and the account is not exhausted.
 */
export const GOOGLE_PLAN_RATE_LIMIT_MARKER = "Per-minute limit on the Google AI Ultra plan";

export function isQuotaExhaustionMessage(errorMessage: string | undefined): boolean {
	if (errorMessage === undefined) return false;
	const text = stripProviderRequestIds(errorMessage);
	if (text.includes(GOOGLE_PLAN_RATE_LIMIT_MARKER)) return false;
	if (!QUOTA_EXHAUSTION_PATTERN.test(text)) return false;
	// senpi#4632: bare "billing" prose on a transient 5xx is not a quota
	// exhaustion unless a stronger quota marker is also present.
	if (!STRONG_QUOTA_EXHAUSTION_PATTERN.test(text) && TRANSIENT_SERVER_SIGNAL_PATTERN.test(text)) {
		return false;
	}
	return true;
}

const NON_QUOTA_NON_RETRYABLE_PATTERNS = [
	// Request-shape rejections: the provider refused the payload we built, not the
	// work it describes. Gateways wrap these in whatever status they like — the
	// observed Apitopia/Kimi case arrives as `500 server_error: Invalid request:
	// tools.function.parameters.type is required and must be "object"` — so the
	// status text alone would classify a permanent failure as transient. The same
	// bytes are rejected on every attempt and on every fallback model, so retrying
	// can only burn the turn. Anchored on the `tools[...]`/`functions[...]` request
	// path so unrelated prose mentioning tools stays retryable.
	"invalid request: tools\\.",
	"invalid request: functions\\.",
	"tools\\.[^ ]*function\\.parameters",
	"tools\\.\\d+\\.function\\.parameters",
	"invalid tool schema",
	// A thinking mode the model does not offer (omo#12316: Kimi K3.1 Pro answers `K3.1 Pro does not support
	// disabled thinking mode`; Anthropic answers `"thinking.type.disabled" is not supported for this model`).
	// The same payload fails every time, whatever status a gateway wraps it in.
	"does not support disabled thinking",
	"thinking\\.type\\.disabled\\W{0,3}is not supported",

	// Google per-user quota route (senpi#8485): a model or feature the plan does not include is refused
	// the same way on every attempt.
	"(?:is not|are not) (?:supported|available) on the Google AI Ultra plan",

	// Legacy text-only SIWC failures. Structured diagnostics take precedence below;
	// this code alone proves no reset time.
	"subscription_sharing_usage_limit_exceeded",
] as const;

const NON_QUOTA_NON_RETRYABLE_PATTERN = buildProviderErrorPattern(NON_QUOTA_NON_RETRYABLE_PATTERNS);

const NON_RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([
	...QUOTA_EXHAUSTION_PATTERNS,
	...NON_QUOTA_NON_RETRYABLE_PATTERNS,
]);

// Legacy status text includes SDK status prefixes and the empty-body gateway's "returned 408".
const MISTRAL_HTTP_STATUS_PREFIX = /^(?:Error:\s*)?Mistral API error \(([45]\d{2})\):/i;
const HTTP_STATUS_IN_MESSAGE = /(?:^(?:Error:\s*)?|\b(?:HTTP|status|returned)\s+)([45]\d{2})(?=\s|[),:]|$)/i;
const HTTP_408_REASON_PHRASE = /\b408\s+Request\s+Timeout\b/gi;

const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([
	// Local credential/auth sidecar lock exhaustion is infrastructure contention,
	// not a provider failure and must stay on the transient retry path.
	"Credential store is busy: lock",
	// Gemini ends a generation with MALFORMED_RESPONSE and no content, intermittently and on the server; the same
	// request usually succeeds on the next attempt. The Google adapters report it as `Provider stopped with: <reason>`.
	"Provider stopped with: MALFORMED_RESPONSE",
	// Generic provider load, HTTP status, and server-side transient failures.
	"overloaded",
	"currently experiencing high demand",
	"rate.?limit",
	"too many requests",
	"429",
	"500",
	"502",
	"503",
	"504",
	"520",
	// Cloudflare 522 (Connection timed out): origin stopped responding; transient
	// like the other 5xx gateway statuses, surfaced as "Error: error code: 522".
	"522",
	"524",
	"service.?unavailable",
	"server.?error",
	"internal.?error",

	// Wrapper/provider text for transient upstream failures, including OpenRouter
	// "Provider returned error" responses (#2264).
	"provider.?returned.?error",
	"exceeded request buffer limit while retrying upstream",

	// Network, proxy, and fetch transport failures. This includes OpenAI Codex
	// raw-fetch failures such as "upstream connect", "connection refused", and
	// "reset before headers" (#733), plus OpenRouter connection drops (#3317).
	"network.?error",
	"connection.?error",
	"connection.?refused",
	"connection.?lost",
	"other side closed",
	"fetch failed",
	"getaddrinfo",
	"ENOTFOUND",
	"EAI_AGAIN",
	"upstream.?connect",
	"upstream.?unavailable",
	"reset before headers",
	"socket hang up",
	"socket connection was closed",
	"timed? out",
	"timeout",
	"terminated",
	"ECONNRESET",

	// WebSocket transports can report close/error text instead of HTTP/fetch text.
	"websocket.?closed",
	"websocket.?error",

	// Premature stream endings from SDKs and transports. Anthropic can throw
	// "stream ended without ..." and "Anthropic stream ended before message_stop"
	// (#4433); Bedrock/Smithy can throw an HTTP/2 no-response error (#3594).
	"ended without",
	"stream ended before message_stop",
	"stream ended before a terminal response event",
	"http2 request did not get a response",

	// Provider-requested retry delay cap failures should flow through the outer
	// retry policy so callers can surface/abort the backoff (#1123).
	"retry delay",

	// Explicit retry guidance emitted mid-stream by OpenAI Responses and Bedrock
	// stream exceptions (#6019).
	"you can retry your request",
	"try your request again",
	"please retry your request",

	// Gateway/proxy-side rejection of the whole model request, e.g. "Error: The
	// model request was rejected. Check the request and try again." (observed in a
	// live session, 2026-08-11). Coupling the rejection sentence to its explicit
	// retry instruction keeps unrelated permission, request-shape, and content-
	// policy rejections terminal while the bounded retry policy absorbs this
	// transient wrapper wording.
	"the model request was rejected\\.\\s*check the request and try again\\.?",

	// Anthropic server-tool pairing rejections, e.g. "`web_search` tool use with id
	// `srvtoolu_...` was found without a corresponding `web_search_tool_result`
	// block". A turn closed before its deferred server tool could answer leaves
	// the unpairable half in history, and replaying it 400s every later request.
	// The Anthropic request builder repairs the replayed history, so a retry sends
	// a valid payload; keeping the class retryable is what lets retry and the model
	// fallback chain unwedge such a session instead of dead-ending it. The trailing
	// backtick keeps the pattern on Anthropic's pairing-error template.
	"was found without a corresponding `",

	// Replayed-reasoning rejections, e.g. "the reasoning_details at position 1271 entry 0
	// must not contain streaming index". A gateway refuses an input reasoning entry that
	// still carries the streaming-assembly `index`, and because the merged array is
	// persisted in the assistant block, every later request in that conversation is
	// rejected identically. The openai-completions request builder strips the field before
	// the retried request is built, so the retry sends a valid payload; same reasoning as
	// the pairing class above, and the retry stays bounded by the policy's attempt budget.
	"must not contain streaming index",

	// An empty stop or tool_use-without-tool-call on a model whose reasoning had already streamed
	// live. The stream-level wrapper (pi-agent-core empty-assistant-recovery) cannot replay such an
	// attempt, so it ends the turn with these exact texts for the turn retry to re-request; the
	// "twice" variants are deliberately absent because the wrapper already spent its own retry.
	escapeRegExp(FORWARDED_EMPTY_RESPONSE_ERROR),
	escapeRegExp(FORWARDED_EMPTY_TOOL_USE_ERROR),

	// gRPC based providers (e.g. NVIDIA NIM)
	"ResourceExhausted",

	// Claude subscription per-request rejection that names no policy reason:
	// `{"type":"error","error":{"type":"forbidden","message":"Request not allowed"}}`
	// (senpi#2376). The same credential answered neighbouring requests with 200 and
	// the burst ended by itself, so a bounded same-model retry recovers where an
	// immediate fallback hop stranded the session. Anchored on the exact `forbidden`
	// type plus the reason-less message, in either field order, so permission_error
	// and forbidden rejections that carry a reason stay terminal.
	'"type"\\s*:\\s*"forbidden"\\s*,\\s*"message"\\s*:\\s*"Request not allowed\\.?"',
	'"message"\\s*:\\s*"Request not allowed\\.?"\\s*,\\s*"type"\\s*:\\s*"forbidden"',

	// Claude Agent SDK session.json lock contention. A second stream/resume
	// hits proper-lockfile while the previous subprocess still holds the file.
	// Same-process retry recovers; hopping providers cannot release that lock.
	"Lock file is already being held",

	// Sign in with ChatGPT: usage or user data temporarily unavailable. Usage
	// failures can arrive mid-stream without an HTTP 503 in the message.
	"subscription_sharing_usage_unavailable",
	"subscription_sharing_user_unavailable",
]);

/**
 * Retry policy: bounded attempts with exponential backoff (`baseDelayMs * 2^(attempt-1)`).
 * `maxAgentDelayMs` caps each computed delay and defaults to 60 seconds.
 * Matches `settings.retry` (`enabled`, `maxRetries`, `baseDelayMs`, `maxAgentDelayMs`) in coding-agent; kept
 * here so the classifier and the policy-driven retry loop live together and stay reusable
 * by the SDK and other callers.
 */
export interface RetryPolicy {
	enabled: boolean;
	/** Max retry attempts (0 = no retries). The initial call never counts as a retry. */
	maxRetries: number;
	/** Base delay in ms. Per-attempt delay is `baseDelayMs * 2^(attempt-1)` before jitter. */
	baseDelayMs: number;
	/** Optional cap for agent-level retry delays in ms. Defaults to 60 seconds. */
	maxAgentDelayMs?: number;
	/** Injectable source used for Codex-style +/-10% backoff jitter. */
	random?: () => number;
}

export const DEFAULT_MAX_AGENT_RETRY_DELAY_MS = 60_000;

/**
 * Per-attempt backoff: `baseDelayMs * 2^(attempt-1)`, jittered by +/-10% through the
 * injectable `random` source, then clamped to `maxAgentDelayMs` (60s by default). The
 * jitter runs before the clamp so a capped delay stays exactly at the cap instead of
 * scattering above it, and the safe-integer guard keeps a large `attempt` from producing
 * `Infinity` before the clamp.
 */
export function retryDelayMs(
	policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs" | "random">,
	attempt: number,
): number {
	const scheduledDelayMs = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
	const sample = Math.min(1, Math.max(0, (policy.random ?? Math.random)()));
	const jitteredDelayMs = Math.round(scheduledDelayMs * (0.9 + sample * 0.2));
	const safeDelay = Number.isSafeInteger(jitteredDelayMs) ? jitteredDelayMs : Number.MAX_SAFE_INTEGER;
	return Math.min(safeDelay, policy.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS);
}

/** Optional callbacks emitted by {@link retryAssistantCall} around each retry. */
export interface RetryCallbacks {
	/** Emitted before the backoff sleep of each retry attempt (1-indexed). */
	onRetryScheduled?: (
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		errorMessage: string,
	) => void | Promise<void>;
	/** Emitted after the backoff sleep, immediately before the retried call starts. */
	onRetryAttemptStart?: () => void | Promise<void>;
	/** Emitted once when the loop ends: success if a later call completed normally. */
	onRetryFinished?: (success: boolean, attempt: number, finalError?: string) => void | Promise<void>;
}

class RetrySleepAbortError extends Error {
	constructor() {
		super("Aborted");
	}
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new RetrySleepAbortError());
			return;
		}
		const timeout = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timeout);
				reject(new RetrySleepAbortError());
			},
			{ once: true },
		);
	});
}

/**
 * Run a producer that signals failure by THROWING, with the same bounded
 * backoff, abort, and callback semantics as {@link retryAssistantCall}.
 *
 * `retryAssistantCall` is value-based: its producer reports failure by resolving
 * an `AssistantMessage` with `stopReason: "error"`. Callers that instead reject
 * (compaction summarization, and any other request pipeline that throws) need
 * the identical retry policy without reshaping their failures into assistant
 * messages first, so both live here and share one implementation of the delay,
 * abort, and callback contract.
 *
 * Behavior:
 * - A resolved value is returned immediately.
 * - A throw that `isRetryable` rejects is rethrown at once: deterministic
 *   failures never spend a retry.
 * - Otherwise the call is retried up to `policy.maxRetries` times with the same
 *   exponential backoff (`baseDelayMs * 2^(attempt-1)`), rethrowing the final
 *   error when the budget is exhausted.
 * - An abort during the backoff sleep stops the loop and rethrows; unlike the
 *   assistant-message path there is no aborted value to normalize to.
 *
 * When `policy` is undefined or disabled the producer runs exactly once and its
 * error propagates unchanged.
 */
export async function retryTransientCall<T>(
	produce: () => Promise<T>,
	isRetryable: (error: unknown) => boolean,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
	callbacks?: RetryCallbacks,
): Promise<T> {
	const maxAttempts = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	let lastRetry: { attempt: number; errorMessage: string } | undefined;
	for (;;) {
		try {
			const value = await produce();
			if (lastRetry) await callbacks?.onRetryFinished?.(true, lastRetry.attempt);
			return value;
		} catch (error) {
			if (error instanceof RetrySleepAbortError) throw error;
			if (attempt >= maxAttempts || !isRetryable(error)) {
				if (lastRetry) {
					await callbacks?.onRetryFinished?.(false, lastRetry.attempt, errorMessageOf(error));
				}
				throw error;
			}

			attempt++;
			lastRetry = { attempt, errorMessage: errorMessageOf(error) };
			const delayMs = retryDelayMs(policy!, attempt);
			await callbacks?.onRetryScheduled?.(attempt, maxAttempts, delayMs, lastRetry.errorMessage);

			try {
				await sleep(delayMs, signal);
			} catch (sleepError) {
				await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
				throw sleepError instanceof RetrySleepAbortError ? error : sleepError;
			}
			await callbacks?.onRetryAttemptStart?.();
		}
	}
}

function errorMessageOf(error: unknown): string {
	if (error instanceof Error) return error.message || "Unknown error";
	return String(error) || "Unknown error";
}

/**
 * Run a single assistant-producing call with bounded retry on transient errors.
 *
 * Behavior:
 * - A successful response is returned immediately. Aborts are terminal and never
 *   retried, but reported as unsuccessful if they happen after a retry was scheduled.
 *   Aborts during the backoff sleep are normalized to an aborted `AssistantMessage`
 *   too, so callers do not need to care when cancellation happened.
 * - A non-retryable error (per {@link isRetryableAssistantError}, including quota/
 *   billing exhaustion) is returned immediately so deterministic errors fail fast.
 * - Otherwise retries up to `maxRetries` times with exponential backoff, emitting
 *   `onRetryScheduled` before each sleep, `onRetryAttemptStart` after each sleep before
 *   the retried call starts, and `onRetryFinished` once at the end (whether the loop
 *   ends in success, exhausted retries, or an aborted backoff).
 *
 * When `policy` is undefined or disabled, the first response is returned unchanged
 * (equivalent to calling `produce()` directly).
 */
export async function retryAssistantCall(
	produce: () => Promise<AssistantMessage>,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	const maxAttempts = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	let lastRetry: { attempt: number; errorMessage: string } | undefined;
	for (;;) {
		const response = await produce();

		// Abort: terminal but not successful. Never retry an aborted message.
		if (response.stopReason === "aborted") {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt);
			return response;
		}

		// Success: non-error, non-abort responses return as-is.
		if (response.stopReason !== "error") {
			if (lastRetry) await callbacks?.onRetryFinished?.(true, lastRetry.attempt);
			return response;
		}

		// Non-retryable, or budget exhausted: return the final error message.
		if (attempt >= maxAttempts || !isRetryableAssistantError(response)) {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt, response.errorMessage);
			return response;
		}

		attempt++;
		lastRetry = { attempt, errorMessage: response.errorMessage || "Unknown error" };
		const delayMs = retryDelayMs(policy!, attempt);
		await callbacks?.onRetryScheduled?.(attempt, maxAttempts, delayMs, lastRetry.errorMessage);

		// Normalize aborts during retry backoff to the same AssistantMessage shape as
		// provider stream aborts, so callers do not need to care when cancellation happened.
		try {
			await sleep(delayMs, signal);
		} catch (error) {
			await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
			if (error instanceof RetrySleepAbortError) {
				const { errorMessage: _errorMessage, ...rest } = response;
				return { ...rest, stopReason: "aborted" };
			}
			throw error;
		}
		await callbacks?.onRetryAttemptStart?.();
	}
}

/**
 * Classifies whether a failed assistant message looks like a transient provider
 * or transport error, so callers can decide if the last assistant turn should be
 * restarted.
 *
 * This does not implement retry policy. Callers should first handle context
 * overflow separately, then apply their own retry budget, backoff, and reporting
 * before restarting the assistant turn.
 */
export function isRetryableAssistantError(message: AssistantMessage): boolean {
	const siwc = siwcRecoveryFromDiagnostic(message.providerDiagnostic);
	if (
		siwc !== undefined &&
		message.stopReason === "error" &&
		message.stopDetails?.type !== "refusal" &&
		message.stopDetails?.type !== "sensitive"
	) {
		return siwc === "transient";
	}
	// A route that does not serve the model answers the same on every attempt, whatever status wraps it.
	if (message.errorCause?.type === "model_config") return false;
	if (
		message.stopReason === "error" &&
		message.diagnostics?.some((diagnostic) => diagnostic.type === OAUTH_REFRESH_UNAVAILABLE_DIAGNOSTIC)
	) {
		return true;
	}
	if (
		message.stopReason !== "error" ||
		message.stopDetails?.type === "refusal" ||
		message.stopDetails?.type === "sensitive" ||
		!message.errorMessage
	) {
		return false;
	}
	return classifyErrorMessage(message.errorMessage, message.providerDiagnostic?.httpStatus) === "retryable";
}

/**
 * Matches the agent-loop stream watchdog failures ("Idle timeout waiting for
 * provider stream after <n>ms", "Provider stream start timed out after
 * <n>ms" and "Provider stream sent only keep-alives and timed out after <n>ms"), the WebSocket liveness verdict ("WebSocket liveness timeout after
 * <n>ms (<k> pings unanswered)"), and the Responses completion-phase verdict
 * ("Provider stream stalled after the last output item: response.completed
 * timed out after <n>ms"). These anchored shapes
 * distinguish provider-stream stalls from unrelated extension, command, or MCP
 * timeout diagnostics.
 */
const PROVIDER_STREAM_STALL_ERROR_PATTERN =
	/^(?:Idle timeout waiting for provider stream after \d+ms|Provider stream start timed out after \d+ms(?: \([^)]*\))?|Provider stream sent only keep-alives and timed out after \d+ms(?: \([^)]*\))?|Provider transport went silent and timed out after \d+ms(?: \([^)]*\))?|WebSocket liveness timeout after \d+ms \(\d+ pings unanswered\)|Provider stream stalled after the last output item: response\.completed timed out after \d+ms)$/i;
const PROVIDER_TRANSPORT_TIMEOUT_ERROR_PATTERN = /^Request timed out\.?$/i;

export function isProviderStreamStallError(message: AssistantMessage): boolean {
	return message.stopReason === "error" && PROVIDER_STREAM_STALL_ERROR_PATTERN.test(message.errorMessage ?? "");
}

/** One row per stall watchdog: how to read its message, and how to explain it. */
const PROVIDER_STALL_PHASES: ReadonlyArray<{
	pattern: RegExp;
	/** What the provider failed to do, in the user's words. */
	symptom: string;
	/** The setting that widens this bound, when one exists. */
	setting?: string;
}> = [
	{
		pattern: /^Provider stream start timed out after (\d+)ms/i,
		symptom: "accepted the request but never started sending a response",
		setting: "retry.provider.streamStartTimeoutMs",
	},
	{
		pattern: /^Provider stream sent only keep-alives and timed out after (\d+)ms/i,
		symptom: "kept the connection alive but sent no response",
		setting: "retry.provider.keepAliveTimeoutMs",
	},
	{
		pattern: /^Provider transport went silent and timed out after (\d+)ms/i,
		symptom: "sent no bytes at all (not even keep-alives)",
		setting: "retry.provider.transportSilenceTimeoutMs",
	},
	{
		pattern: /^Idle timeout waiting for provider stream after (\d+)ms/i,
		symptom: "started the response and then went silent",
		setting: "retry.provider.timeoutMs",
	},
	{
		pattern: /^WebSocket liveness timeout after (\d+)ms/i,
		symptom: "stopped answering connection health checks",
	},
	{
		pattern: /^Provider stream stalled after the last output item: response\.completed timed out after (\d+)ms/i,
		symptom: "finished its output but never sent the end-of-response event",
	},
];

export interface ProviderStallDescriptionOptions {
	/** Same-model attempts already spent on this turn. */
	attempts?: number;
	/** Selector of the model that stalled, for example `anthropic/claude-opus-5`. */
	model?: string;
	/**
	 * Appends the "what to do next" sentence. Omit it while the turn can still
	 * recover: a retry in flight is not the moment to tell the user to act.
	 */
	recovery?: "no-fallback-configured" | "chain-exhausted";
}

export function formatStallDuration(timeoutMs: number): string {
	if (timeoutMs < 1000) return `${timeoutMs}ms`;
	if (timeoutMs < 120_000) return `${Math.round(timeoutMs / 100) / 10}s`;
	return `${Math.round(timeoutMs / 6000) / 10}m`;
}

/**
 * Plain-language replacement for a stall watchdog's own `Error.message`.
 *
 * The watchdog wording (`Provider stream start timed out after 180000ms ...`)
 * is a classifier token - {@link isProviderStreamStallError} and the turn retry
 * gate both match on it - so it must stay on the assistant message. It was also
 * the only thing the user ever saw when a turn died on a stall, which explains
 * nothing and names no next step (senpi#1740). Every user-facing surface routes
 * the message through here first and falls back to the raw text for anything
 * that is not a stall.
 */
export function describeProviderStallForUser(
	errorMessage: string | undefined,
	options: ProviderStallDescriptionOptions = {},
): string | undefined {
	if (!errorMessage) return undefined;
	for (const { pattern, symptom, setting } of PROVIDER_STALL_PHASES) {
		const match = pattern.exec(errorMessage);
		if (!match) continue;
		const subject = options.model ? `The provider for ${options.model}` : "The provider";
		const duration = formatStallDuration(Number(match[1]));
		const sentences = [`${subject} ${symptom} within ${duration}, so the request was cancelled.`];
		const attempts = options.attempts ?? 0;
		if (attempts > 0) {
			sentences.push(`Retried ${attempts} time${attempts === 1 ? "" : "s"} on the same model with the same result.`);
		}
		if (options.recovery) {
			const raise = setting ? `, or raise ${setting} in settings (0 disables the bound)` : "";
			const lead =
				options.recovery === "no-fallback-configured"
					? "No fallback model is configured for it, so nothing could take the turn over: run /fallback to add one"
					: "Every model in its fallback chain was tried as well: run /fallback to review the chain";
			sentences.push(`${lead}, send the message again${raise}.`);
		}
		return sentences.join(" ");
	}
	return undefined;
}

/**
 * Classifies timeout failures that originate from the provider stream or its
 * transport. Transport timeouts may arrive as `aborted`; stream watchdog
 * failures are ordinary error responses.
 */
export function isProviderTimeoutError(message: AssistantMessage): boolean {
	if (message.abortSource === "provider") return true;
	if (isProviderStreamStallError(message)) return true;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return false;
	return PROVIDER_TRANSPORT_TIMEOUT_ERROR_PATTERN.test(message.errorMessage ?? "");
}

/**
 * Classifies a raw error-message string with the same transient-vs-terminal
 * rules as {@link isRetryableAssistantError}, for callers that hold a thrown
 * `Error` instead of an `AssistantMessage` (e.g. compaction summarization
 * failures that must decide between degrading and surfacing loudly).
 */
export function isRetryableErrorMessage(errorMessage: string): boolean {
	return classifyErrorMessage(errorMessage) === "retryable";
}

/**
 * Tri-state form of {@link isRetryableErrorMessage}. The regexes only carry
 * three outcomes — a non-retryable match, a retryable match, or no match at
 * all. Non-retryable still outranks retryable. When supplied, the structured
 * HTTP status takes precedence over legacy text for the 408 signal.
 */
export function classifyErrorMessage(
	errorMessage: string,
	httpStatus?: number,
): "non-retryable" | "retryable" | "unknown" {
	const text = stripProviderRequestIds(errorMessage);
	if (text.includes(GOOGLE_PLAN_RATE_LIMIT_MARKER)) return "retryable";
	if (NON_RETRYABLE_PROVIDER_ERROR_PATTERN.test(text)) {
		// senpi#4632: when the only non-retryable signal is bare "billing" prose
		// on a transient 5xx, the failure is a server-side transient, not a
		// spent account — let the retryable patterns (503, timeout, ...) decide.
		// A stronger quota marker or a request-shape/subscription marker keeps
		// the terminal verdict, whatever status wraps it.
		if (
			isQuotaExhaustionMessage(text) ||
			NON_QUOTA_NON_RETRYABLE_PATTERN.test(text) ||
			!TRANSIENT_SERVER_SIGNAL_PATTERN.test(text)
		) {
			return "non-retryable";
		}
	}
	// The Mistral prefix is the HTTP status; anything after it is free-form response text.
	const status = httpStatus ?? MISTRAL_HTTP_STATUS_PREFIX.exec(text)?.[1] ?? HTTP_STATUS_IN_MESSAGE.exec(text)?.[1];
	// A reason phrase quoted in a non-408 body must not re-enter via the generic "timeout" pattern.
	const without408Reason = text.replace(HTTP_408_REASON_PHRASE, "");
	if (status === 408 || status === "408" || (status === undefined && without408Reason !== text)) {
		return "retryable";
	}
	if (RETRYABLE_PROVIDER_ERROR_PATTERN.test(without408Reason)) return "retryable";
	return "unknown";
}
