import type {
	ProviderDiagnostic,
	ProviderDiagnosticCategory,
	ProviderDiagnosticEvidence,
} from "../provider-diagnostic.ts";
import { siwcErrorForCode } from "./provider-diagnostic-carrier.ts";

/** Serialized UTF-8 budget for one emitted diagnostic. */
export const PROVIDER_DIAGNOSTIC_MAX_BYTES = 512;

const CREDENTIAL_POOL_BLOCKED_CODE = "credential_pool_blocked";

/** A credential pool whose every account is limited until `resetsAt`, the soonest one is due back. */
export function credentialPoolBlockedDiagnostic(resetsAt: number): ProviderDiagnostic | undefined {
	return buildProviderDiagnostic({
		category: "rate_limit",
		code: CREDENTIAL_POOL_BLOCKED_CODE,
		evidence: "structured_code",
		resetsAt,
	});
}

/**
 * Closed allowlist of provider error tokens and the family each one proves.
 * Exact tokens only: Anthropic `error.type` values, OpenAI-compatible
 * `error.code` values, and the precise OpenAI-compatible `error.type` values
 * that stand in for a missing code (`exceeded_current_quota_error`, senpi#4950).
 * `billing_error` proves a billing failure, not quota exhaustion, so it stays `unknown`.
 * `credential_pool_blocked` is senpi's own token for a credential pool whose every account waits on a
 * rate or usage limit (senpi#3975).
 */
export function categoryForProviderCode(code: string): ProviderDiagnosticCategory | undefined {
	const siwc = siwcErrorForCode(code);
	if (siwc !== undefined) return siwc.category;
	switch (code) {
		// `account_pool_auth_blocked`: a subscription account pool that refused the request locally because every account needs a new login.
		case "authentication_error":
		case "invalid_api_key":
		case "account_pool_auth_blocked":
			return "auth";
		// `account_pool_blocked`: a subscription account pool that refused the request locally until its soonest reset (senpi#4672).
		case "rate_limit_error":
		case "rate_limit_exceeded":
		case CREDENTIAL_POOL_BLOCKED_CODE:
		case "account_pool_blocked":
			return "rate_limit";
		case "insufficient_quota":
		case "exceeded_current_quota_error":
		case "usage_limit_reached":
		case "usage_not_included":
			return "quota";
		case "context_length_exceeded":
			return "context_limit";
		case "invalid_request_error":
			return "invalid_request";
		case "overloaded_error":
		case "api_error":
		case "timeout_error":
			return "provider_unavailable";
		// `account_pool_unavailable`: a pool held by blocks nothing lifts on its own (billing, organization, unknown), so
		// someone must unblock or reset an account (senpi#8286). Not a limit: a goal never parks on it.
		case "billing_error":
		case "permission_error":
		case "not_found_error":
		case "account_pool_unavailable":
			return "unknown";
		default:
			return undefined;
	}
}

/**
 * TLS chain-verification failures the runtime puts on a handshake error: the server's chain does not
 * reach a trusted root, or ends in a self-signed certificate (senpi#5244). A hostname mismatch
 * (`ERR_TLS_CERT_ALTNAME_INVALID`) and an expired certificate (`CERT_HAS_EXPIRED`) are other failures.
 */
const TLS_CHAIN_VERIFICATION_CODES: ReadonlySet<string> = new Set([
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"CERT_UNTRUSTED",
]);

export function isTlsChainVerificationCode(code: string): boolean {
	return TLS_CHAIN_VERIFICATION_CODES.has(code);
}

/**
 * Closed allowlist of transport failures: Node `errno` / undici `code` names, TLS chain-verification
 * codes, and the provider SDKs' connection error class names (`APIConnectionError`,
 * `APIConnectionTimeoutError`). Read only from the error chain's `code` and `name` fields, never from
 * message text.
 */
export function categoryForTransportCode(code: string): ProviderDiagnosticCategory | undefined {
	switch (code) {
		case "ECONNRESET":
		case "ECONNREFUSED":
		case "ETIMEDOUT":
		case "ENOTFOUND":
		case "EAI_AGAIN":
		case "EPIPE":
		case "UND_ERR_SOCKET":
		case "UND_ERR_CONNECT_TIMEOUT":
		case "UND_ERR_HEADERS_TIMEOUT":
		case "UND_ERR_BODY_TIMEOUT":
		case "UND_ERR_CLOSED":
		case "APIConnectionError":
		case "APIConnectionTimeoutError":
			return "network";
		default:
			return isTlsChainVerificationCode(code) ? "network" : undefined;
	}
}

/** The HTTP status a recognized token may arrive with; anything else is contradictory evidence. */
export function isProviderCodeStatusCompatible(code: string, status: number): boolean {
	const siwc = siwcErrorForCode(code);
	if (siwc !== undefined) return status === siwc.status;
	switch (code) {
		case "authentication_error":
		case "invalid_api_key":
			return status === 401;
		case "rate_limit_error":
		case "rate_limit_exceeded":
		case CREDENTIAL_POOL_BLOCKED_CODE:
		case "insufficient_quota":
		case "exceeded_current_quota_error":
		case "usage_limit_reached":
		case "usage_not_included":
			return status === 429;
		case "context_length_exceeded":
		case "invalid_request_error":
			return status === 400;
		case "overloaded_error":
		case "api_error":
		case "timeout_error":
			return status >= 500 && status <= 599;
		case "billing_error":
			return status === 402;
		case "permission_error":
			return status === 403;
		case "not_found_error":
			return status === 404;
		default:
			return false;
	}
}

/**
 * A provider error type outside the allowlist that is still safe to show: lowercase words joined by
 * `_` or `.` (`invalid_prompt`, `response.failed`). Digits, capitals and dashes are refused, so key
 * material never passes as a code. It only ever names an `unknown` failure, with no status beside it.
 */
const OPAQUE_PROVIDER_CODE = /^[a-z]+(?:[_.][a-z]+)*$/;
const OPAQUE_PROVIDER_CODE_MAX_LENGTH = 64;

export function isOpaqueProviderCode(code: string): boolean {
	return (
		code.length <= OPAQUE_PROVIDER_CODE_MAX_LENGTH &&
		OPAQUE_PROVIDER_CODE.test(code) &&
		categoryForProviderCode(code) === undefined
	);
}

/** A reset instant (epoch ms) a limit diagnostic may carry: an integer between 2000 and 2100. */
export function isProviderDiagnosticResetsAt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 946_684_800_000 && value < 4_102_444_800_000;
}

/** Status-only family. 402/403/429 alone cannot tell quota, auth and rate limit apart. */
export function categoryForProviderStatus(status: number): ProviderDiagnosticCategory {
	if (status === 401) return "auth";
	if (status === 400) return "invalid_request";
	if (status >= 500 && status <= 599) return "provider_unavailable";
	return "unknown";
}

export function isProviderDiagnosticStatus(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599;
}

export function isProviderDiagnosticCategory(value: unknown): value is ProviderDiagnosticCategory {
	switch (value) {
		case "auth":
		case "rate_limit":
		case "quota":
		case "context_limit":
		case "invalid_request":
		case "provider_unavailable":
		case "network":
		case "unknown":
			return true;
		default:
			return false;
	}
}

/** Fresh flat object, one field at a time, dropped when it exceeds the byte budget. */
export function buildProviderDiagnostic(input: {
	category: ProviderDiagnosticCategory;
	httpStatus?: number;
	code?: string;
	evidence: ProviderDiagnosticEvidence;
	resetsAt?: number;
	route?: "siwc";
}): ProviderDiagnostic | undefined {
	const diagnostic: ProviderDiagnostic = { category: input.category, evidence: input.evidence };
	if (input.httpStatus !== undefined) diagnostic.httpStatus = input.httpStatus;
	if (input.code !== undefined) diagnostic.code = input.code;
	if (input.route !== undefined) diagnostic.route = input.route;
	if (input.resetsAt !== undefined && (input.category === "quota" || input.category === "rate_limit"))
		diagnostic.resetsAt = input.resetsAt;
	const size = new TextEncoder().encode(JSON.stringify(diagnostic)).length;
	return size <= PROVIDER_DIAGNOSTIC_MAX_BYTES ? diagnostic : undefined;
}

export interface ProviderFailureFacts {
	/** Status read from the transport error; `undefined` for an in-stream error. */
	readonly status: unknown;
	readonly code: string | undefined;
}

/**
 * Classify already-extracted structured facts. A supplied status that is not a
 * valid 4xx/5xx integer, or a recognized code that contradicts the status,
 * yields nothing. An unrecognized code proves nothing and is discarded; a valid
 * status may still classify on its own.
 */
export function classifyProviderFailure(facts: ProviderFailureFacts): ProviderDiagnostic | undefined {
	const statusSupplied = facts.status !== undefined && facts.status !== null;
	if (statusSupplied && !isProviderDiagnosticStatus(facts.status)) return undefined;
	const status = statusSupplied && isProviderDiagnosticStatus(facts.status) ? facts.status : undefined;
	const category = facts.code === undefined ? undefined : categoryForProviderCode(facts.code);
	if (facts.code !== undefined && category !== undefined) {
		if (status !== undefined && !isProviderCodeStatusCompatible(facts.code, status)) return undefined;
		return buildProviderDiagnostic({
			category,
			...(status === undefined ? {} : { httpStatus: status }),
			code: facts.code,
			evidence: "structured_code",
		});
	}
	if (status === undefined) return undefined;
	return buildProviderDiagnostic({
		category: categoryForProviderStatus(status),
		httpStatus: status,
		evidence: "structured_status",
	});
}
