import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { parseRetryAfterMsMarker } from "@earendil-works/pi-ai/utils/retry-hint";
import { lastAssistantMessage } from "./last-assistant-message.ts";

export const PROVIDER_RETRY_BASE_MS = 15_000;
const PROVIDER_RETRY_CAP_MS = 30 * 60_000;
const PROVIDER_RETRY_WAKE_CAP_MS = 6 * 60 * 60_000;
const WAKE_MARGIN_MS = 1_000;
// setTimeout fires at once for any delay above a signed 32-bit millisecond count.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

const ISO_INSTANT = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;

/**
 * Prefer a provider's structured usage reset, then its retry-after marker. Legacy
 * pool guidance falls back to the earliest future ISO instant in the error only.
 */
export function providerRetryAt(messages: readonly AgentMessage[], now: number): number | undefined {
	const failure = lastAssistantMessage(messages);
	const diagnostic = failure?.providerDiagnostic;
	const reset = diagnostic?.resetsAt;
	if (
		(diagnostic?.category === "quota" || diagnostic?.category === "rate_limit") &&
		reset !== undefined &&
		Number.isFinite(reset) &&
		reset > now
	) {
		return reset;
	}
	const text = failure?.errorMessage ?? "";
	const retryAfterMs = parseRetryAfterMsMarker(text);
	if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
		return now + retryAfterMs;
	}
	const instants = [...text.matchAll(ISO_INSTANT)]
		.map((match) => Date.parse(match[0]))
		.filter((at) => Number.isFinite(at) && at > now);
	return instants.length === 0 ? undefined : Math.min(...instants);
}

/** Re-checks of a limit that never clears before the goal parks until a sign-in, a block reset or input (senpi#4085). */
export const GOAL_LIMIT_WAIT_WAKE_LIMIT = 48;

/** The shortest wait before the `attempt`-th limit re-check: the provider backoff, 15 s doubling to 30 min. */
export function limitWaitFloorMs(attempt: number): number {
	return Math.min(PROVIDER_RETRY_CAP_MS, PROVIDER_RETRY_BASE_MS * 2 ** (Math.max(1, attempt) - 1));
}

/**
 * The turn ended on a provider refusing for a usage or rate limit, not on an outage (senpi#4085). An OpenAI-compatible
 * adapter reports a bare 429 as a status-only diagnostic (`unknown` + 429); that status is still a limit.
 */
export function isLimitRefusal(messages: readonly AgentMessage[]): boolean {
	const diagnostic = lastAssistantMessage(messages)?.providerDiagnostic;
	return (
		diagnostic?.category === "rate_limit" ||
		diagnostic?.category === "quota" ||
		(diagnostic?.category === "unknown" && diagnostic.httpStatus === 429)
	);
}

/**
 * How long to wait before the `attempt`-th consecutive provider-recovery
 * continuation (senpi#3264). A stated unblock time is the wake; otherwise the
 * first retry is immediate and later ones back off exponentially, so a
 * provider that is certainly down is not hammered and the goal is still there
 * when it comes back.
 */
/**
 * The wait before the one resume after an exhausted fallback ladder (senpi#3709). Unlike
 * `providerRetryDelayMs` it is not capped at the wake cap: an earlier wake would only hit the
 * same limits again.
 */
export function exhaustedLadderResumeDelayMs(resumeAt: number, now: number): number {
	return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, resumeAt - now) + WAKE_MARGIN_MS);
}

/**
 * A stable per-session offset in [0, PROVIDER_RETRY_BASE_MS): FNV-1a over the session id, so sessions that failed
 * together do not wake together after a restart.
 */
function restartRetrySpreadMs(sessionId: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < sessionId.length; index++) {
		hash ^= sessionId.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash % PROVIDER_RETRY_BASE_MS;
}

/**
 * The wait a restart re-arms for a run that ended on a provider error (senpi#7449): the backoff the failed run had
 * earned, measured from the failed answer, so the remainder is honoured rather than restarted. A backoff that already
 * ran out waits the wake margin, so the wake never runs during start, and every wait gains a per-session offset.
 */
export function restartProviderRetryDelayMs(
	failure: Extract<AgentMessage, { role: "assistant" }>,
	attempts: number,
	sessionId: string,
	now: number,
): number {
	const failedAt = failure.timestamp;
	const backoff = providerRetryDelayMs(attempts, providerRetryAt([failure], failedAt), failedAt);
	const sinceFailure = isLimitRefusal([failure]) ? Math.max(backoff, limitWaitFloorMs(attempts)) : backoff;
	return Math.max(WAKE_MARGIN_MS, failedAt + sinceFailure - now) + restartRetrySpreadMs(sessionId);
}

export function providerRetryDelayMs(attempt: number, retryAt: number | undefined, now: number): number {
	if (retryAt !== undefined) return Math.min(PROVIDER_RETRY_WAKE_CAP_MS, retryAt - now + WAKE_MARGIN_MS);
	if (attempt <= 1) return 0;
	return Math.min(PROVIDER_RETRY_CAP_MS, PROVIDER_RETRY_BASE_MS * 2 ** (attempt - 2));
}
