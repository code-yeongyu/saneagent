/**
 * Error responses of the Google per-user quota endpoint (`interactions:createPerUserQuota`, Google AI Ultra plan),
 * turned into messages for the user.
 *
 * The message keeps Google's own text and adds a hint where that text does not say what to do: sign in again,
 * account not eligible, monthly allowance used up, a model or feature the plan does not include. A per-minute 429
 * is left to the shared retry rules; the monthly allowance and anything outside the plan fail at once, and their
 * wording is listed as terminal in `utils/retry.ts`.
 *
 * Bodies come as a JSON object, a JSON array of `google.rpc.Status` objects, or an SSE `event: error` frame.
 */

import { GOOGLE_PLAN_RATE_LIMIT_MARKER } from "../utils/retry.ts";

export interface GoogleInteractionsError {
	message: string;
	/** Fail at once instead of going through the shared retry rules. */
	final: boolean;
}

interface ErrorBody {
	message: string;
	/** `ErrorInfo.reason`, e.g. `ACCESS_TOKEN_SCOPE_INSUFFICIENT`. */
	reason?: string;
	/** The `QuotaFailure` violation: the monthly or daily one when present, else the first. */
	quota?: { allowance: boolean; limit?: number };
}

const SIGN_IN_AGAIN = "Run /login to sign in again.";
const NOT_ELIGIBLE =
	"This Google account is not eligible for the Google AI Ultra plan route: a personal Google AI Ultra plan is required, or use an API key instead.";
// Google sends a short default Retry-After (such as 30 s) when it has no reset time; only longer values are a reset.
const MIN_RESET_SECONDS = 300;
/** Marker text `utils/retry.ts` treats as quota exhaustion. */
const GOOGLE_PLAN_ALLOWANCE_MARKER = "Monthly Google AI Ultra plan allowance reached";
/** Marker text `utils/retry.ts` treats as a permanent refusal. */
const GOOGLE_PLAN_UNSUPPORTED_MARKER = "on the Google AI Ultra plan";

// Google's allowance text, e.g. "You've reached your monthly Google AI Ultra allowance in third-party apps."
const ALLOWANCE_MESSAGE = /reached (?:your monthly|today's) .*?(?:allowance|limit)/i;
const PLAN_REFUSAL =
	/not supported for per-user quota|(?:isn't|aren't|is not|are not) (?:supported|available) for this request/i;

/** Features the plan's route does not serve, named the way Google's messages and quota ids name them. */
const UNSUPPORTED_FEATURES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
	{ name: "Search grounding", pattern: /search grounding|google[ _]?search|grounding/i },
	{ name: "File search", pattern: /file[ _]?search/i },
	{ name: "Image generation", pattern: /image generation|generate[ _]?images?|imagen/i },
	{ name: "Text-to-speech", pattern: /text[ -]to[ -]speech|\btts\b|speech generation/i },
];

/** gRPC status names Google uses in error envelopes, for streamed errors that carry no HTTP status code. */
const RPC_STATUS_CODES: Readonly<Record<string, number>> = {
	INVALID_ARGUMENT: 400,
	FAILED_PRECONDITION: 400,
	UNAUTHENTICATED: 401,
	PERMISSION_DENIED: 403,
	NOT_FOUND: 404,
	RESOURCE_EXHAUSTED: 429,
	UNAVAILABLE: 503,
};

/** Classify an `error` event of the SSE stream (sent after a 200) exactly like the matching HTTP failure. */
export function classifyGoogleInteractionsStreamError(
	error: { code?: unknown; status?: unknown; message?: unknown } | undefined,
	modelId: string,
): GoogleInteractionsError {
	const status =
		typeof error?.code === "number"
			? error.code
			: ((typeof error?.status === "string" ? RPC_STATUS_CODES[error.status] : undefined) ?? 500);
	return classifyGoogleInteractionsError({
		status,
		headers: new Headers(),
		body: JSON.stringify({ error: { message: "Google stream error", ...error } }),
		modelId,
	});
}

/** Classify a non-2xx response: Google's message plus a hint, and whether it must not be retried. */
export function classifyGoogleInteractionsError(input: {
	status: number;
	headers: Headers;
	body: string;
	modelId: string;
}): GoogleInteractionsError {
	const { status, headers, modelId } = input;
	const error = parseErrorBody(input.body);
	const message = (hint: string | undefined) => [String(status), error.message, hint].filter(Boolean).join(" ");

	const feature = unsupportedFeature(status, error);
	if (feature)
		return { message: message(feature + " is not supported " + GOOGLE_PLAN_UNSUPPORTED_MARKER + "."), final: true };

	if (status === 429) {
		const retryAfter = Number(headers.get("retry-after") ?? Number.NaN);
		const wait = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined;
		const upgradeOnly =
			/upgrade your tier/i.test(error.message) && !/retry in/i.test(error.message) && wait === undefined;
		const allowance = ALLOWANCE_MESSAGE.test(error.message);
		// A zero limit is Google's answer for a model outside the plan, not a used-up allowance.
		if (!allowance && (error.quota?.limit === 0 || upgradeOnly)) {
			return { message: message(notOnPlan(modelId)), final: true };
		}
		if (allowance || error.quota?.allowance || (wait !== undefined && wait >= MIN_RESET_SECONDS)) {
			const resets =
				wait !== undefined && wait >= MIN_RESET_SECONDS ? " Resets in " + formatDuration(wait) + "." : "";
			// All plan models share one allowance, so switching model does not help.
			return {
				message: message(GOOGLE_PLAN_ALLOWANCE_MARKER + "." + resets + " Use an API key until then."),
				final: true,
			};
		}
		// Google words a burst limit as "Quota exceeded ...PerMinute"; the marker keeps it retryable (utils/retry.ts).
		return { message: message(GOOGLE_PLAN_RATE_LIMIT_MARKER + "; retrying shortly."), final: false };
	}
	if (status === 400 && PLAN_REFUSAL.test(error.message)) return { message: message(notOnPlan(modelId)), final: true };
	if (status === 401) return { message: message(SIGN_IN_AGAIN), final: true };
	if (
		status === 403 &&
		(error.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(error.message))
	) {
		return { message: message(SIGN_IN_AGAIN), final: true };
	}
	if (status === 402 || status === 403) return { message: message(NOT_ELIGIBLE), final: true };
	return { message: message(undefined), final: false };
}

function unsupportedFeature(status: number, error: ErrorBody): string | undefined {
	const refused =
		status === 400 ||
		status === 403 ||
		(status === 429 && (error.quota?.limit === 0 || /upgrade your tier/i.test(error.message)));
	if (!refused) return undefined;
	return UNSUPPORTED_FEATURES.find((feature) => feature.pattern.test(error.message))?.name;
}

function notOnPlan(modelId: string): string {
	return modelId + " is not available " + GOOGLE_PLAN_UNSUPPORTED_MARKER + ". Choose another model.";
}

/** "12d 4h", "5h 18m" or "7m" for a number of seconds, rounded up to whole minutes. */
function formatDuration(seconds: number): string {
	const totalMinutes = Math.ceil(seconds / 60);
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return days + "d " + hours + "h";
	return hours > 0 ? hours + "h " + minutes + "m" : minutes + "m";
}

/** Message, `ErrorInfo.reason` and the quota violation from any of the three body shapes; else the raw text. */
function parseErrorBody(body: string): ErrorBody {
	const trimmed = body.trim();
	const json = /^[[{]/.test(trimmed)
		? trimmed
		: trimmed
				.split("\n")
				.find((line) => line.startsWith("data:"))
				?.slice(5)
				.trim();
	let parsed: unknown;
	try {
		parsed = JSON.parse(json ?? "");
	} catch {
		return { message: trimmed };
	}
	const first: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
	const error = (first as { error?: { message?: unknown; details?: unknown } } | null)?.error;
	if (typeof error?.message !== "string") return { message: trimmed };
	const details = Array.isArray(error.details) ? (error.details as Record<string, unknown>[]) : [];
	const reason = details.find((d) => String(d["@type"]).endsWith("google.rpc.ErrorInfo"))?.reason;
	const violations = details.find((d) => String(d["@type"]).endsWith("google.rpc.QuotaFailure"))?.violations;
	const list = Array.isArray(violations) ? (violations as { quotaId?: unknown; quotaValue?: unknown }[]) : [];
	const isAllowance = (v: { quotaId?: unknown }) =>
		typeof v.quotaId === "string" && /Month|Per30Days|Week/.test(v.quotaId);
	const violation = list.find(isAllowance) ?? list[0];
	// `quotaValue` is an int64, which JSON carries as a string.
	const value = violation?.quotaValue;
	const limit = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : Number.NaN;
	return {
		message: error.message,
		...(typeof reason === "string" && { reason }),
		...(violation && { quota: { allowance: isAllowance(violation), ...(Number.isFinite(limit) && { limit }) } }),
	};
}
