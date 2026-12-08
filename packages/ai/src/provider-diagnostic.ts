import {
	type AccountPoolDiagnostic,
	isAccountPoolCode,
	parseAccountPoolDiagnostic,
} from "./provider-diagnostic-account-pool.ts";
import { peekProviderDiagnostic } from "./utils/provider-diagnostic-carrier.ts";
import {
	buildProviderDiagnostic,
	categoryForProviderCode,
	categoryForProviderStatus,
	categoryForTransportCode,
	isOpaqueProviderCode,
	isProviderCodeStatusCompatible,
	isProviderDiagnosticCategory,
	isProviderDiagnosticResetsAt,
	isProviderDiagnosticStatus,
	isTlsChainVerificationCode,
	PROVIDER_DIAGNOSTIC_MAX_BYTES,
} from "./utils/provider-diagnostic-vocabulary.ts";

/** Closed failure families. `unknown` is kept rather than guessed. */
export type ProviderDiagnosticCategory =
	| "auth"
	| "rate_limit"
	| "quota"
	| "context_limit"
	| "invalid_request"
	| "provider_unavailable"
	| "network"
	| "unknown";

/** Which structured provider field decided the category. */
export type ProviderDiagnosticEvidence = "structured_status" | "structured_code" | "structured_transport";

/**
 * Bounded, redaction-safe classification of a provider rejection, minted only by
 * a provider adapter from structured metadata (its own HTTP response, an SDK
 * transport error, or an explicit SSE error envelope). The diagnostic leaves
 * `errorMessage` unchanged but can inform retry decisions.
 */
export interface ProviderDiagnostic {
	category: ProviderDiagnosticCategory;
	/**
	 * Integer 400..599. Absent for an error delivered inside an HTTP 200 stream.
	 * A 408 makes an otherwise non-terminal failure eligible for same-model retry.
	 */
	httpStatus?: number;
	/** Provider token from the closed allowlist, never raw provider text. */
	code?: string;
	evidence: ProviderDiagnosticEvidence;
	/** Adapter-selected SIWC route; keeps direct-admission policy separate from API-key routes. */
	route?: "siwc";
	/** When a `quota` or `rate_limit` failure resets (epoch ms), when the provider named it. */
	resetsAt?: number;
	/**
	 * Only on a local account-pool refusal (`account_pool_*` codes): every account with its block reason and until
	 * when, plus the typed next step (senpi#8286). Bounded on its own; the flat fields keep their byte budget.
	 */
	accountPool?: AccountPoolDiagnostic;
}

export {
	type AccountPoolBlockedAccount,
	type AccountPoolDiagnostic,
	type AccountPoolNextStep,
	accountPoolNextStep,
} from "./provider-diagnostic-account-pool.ts";
export { isTlsChainVerificationCode, PROVIDER_DIAGNOSTIC_MAX_BYTES };

/** `diagnostic` with the pool detail `raw` carries, or undefined when a pool code's detail is present but invalid. */
function withAccountPool(diagnostic: ProviderDiagnostic | undefined, raw: unknown): ProviderDiagnostic | undefined {
	if (diagnostic === undefined || raw === undefined) return diagnostic;
	if (diagnostic.code === undefined || !isAccountPoolCode(diagnostic.code)) return undefined;
	const accountPool = parseAccountPoolDiagnostic(raw);
	return accountPool === undefined ? undefined : { ...diagnostic, accountPool };
}

function readField(
	value: object,
	key: "category" | "evidence" | "httpStatus" | "code" | "resetsAt" | "route" | "accountPool",
): unknown {
	return Reflect.get(value, key);
}

/**
 * Revalidate a diagnostic that crossed a boundary (wire, persisted record,
 * agent state) and return a fresh canonical copy. The fields must describe the
 * one classification the fixed mapping implies; anything else is dropped whole.
 */
export function sanitizeProviderDiagnostic(value: unknown): ProviderDiagnostic | undefined {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const category = readField(value, "category");
		const evidence = readField(value, "evidence");
		const httpStatus = readField(value, "httpStatus");
		const code = readField(value, "code");
		const resetsAt = readField(value, "resetsAt");
		const route = readField(value, "route");
		if (route !== undefined && route !== "siwc") return undefined;
		const routed = route === "siwc" ? ({ route } as const) : {};
		if (!isProviderDiagnosticCategory(category)) return undefined;
		if (httpStatus !== undefined && !isProviderDiagnosticStatus(httpStatus)) return undefined;
		if (resetsAt !== undefined && !isProviderDiagnosticResetsAt(resetsAt)) return undefined;
		const reset = resetsAt === undefined ? {} : { resetsAt };
		if (evidence === "structured_status") {
			if (code !== undefined || !isProviderDiagnosticStatus(httpStatus)) return undefined;
			if (category !== categoryForProviderStatus(httpStatus)) return undefined;
			return buildProviderDiagnostic({ category, httpStatus, evidence, ...reset, ...routed });
		}
		if (evidence === "structured_transport") {
			if (httpStatus !== undefined || typeof code !== "string") return undefined;
			if (categoryForTransportCode(code) !== category) return undefined;
			return buildProviderDiagnostic({ category, code, evidence });
		}
		if (evidence !== "structured_code" || typeof code !== "string") return undefined;
		if (isOpaqueProviderCode(code)) {
			if (category !== "unknown" || httpStatus !== undefined) return undefined;
			return buildProviderDiagnostic({ category, code, evidence });
		}
		if (categoryForProviderCode(code) !== category) return undefined;
		if (httpStatus !== undefined && !isProviderCodeStatusCompatible(code, httpStatus)) return undefined;
		return withAccountPool(
			buildProviderDiagnostic({
				category,
				...(httpStatus === undefined ? {} : { httpStatus }),
				code,
				evidence,
				...reset,
				...routed,
			}),
			readField(value, "accountPool"),
		);
	} catch {
		return undefined;
	}
}

/**
 * Read the diagnostic a provider adapter attached to a thrown error, as a fresh
 * validated copy. A `providerDiagnostic` property an error declares on itself
 * reads as absent.
 */
export function readProviderDiagnostic(error: unknown): ProviderDiagnostic | undefined {
	return sanitizeProviderDiagnostic(peekProviderDiagnostic(error));
}
