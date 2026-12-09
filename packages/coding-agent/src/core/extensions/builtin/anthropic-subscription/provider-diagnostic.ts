import {
	type AccountPoolBlockedAccount,
	accountPoolDetail,
	type ProviderDiagnostic,
	type ProviderDiagnosticCategory,
	sanitizeProviderDiagnostic,
} from "@earendil-works/pi-ai";
import { isThinkingBindingMismatchText } from "@earendil-works/pi-ai/api/anthropic-thinking-binding";
import { AllAccountsBlockedError, isUserActionBlock } from "./affinity.ts";
import { classifySdkError, type SdkErrorKind } from "./errors.ts";
import { ClassifiedSdkError } from "./failover.ts";

/** The allowlisted provider token each classified SDK failure proves; kinds that prove nothing map to none. */
const SDK_KIND_DIAGNOSTICS: Partial<
	Record<SdkErrorKind, { readonly category: ProviderDiagnosticCategory; readonly code: string }>
> = {
	auth_error: { category: "auth", code: "authentication_error" },
	login_unreadable: { category: "auth", code: "authentication_error" },
	rate_limit: { category: "rate_limit", code: "rate_limit_error" },
	overloaded: { category: "provider_unavailable", code: "overloaded_error" },
	billing: { category: "unknown", code: "billing_error" },
	org_not_allowed: { category: "unknown", code: "permission_error" },
	context_overflow: { category: "context_limit", code: "context_length_exceeded" },
};

const CAUSE_DEPTH = 8;

/**
 * The pool detail of a refusal: every account, and what to do next given when the pool comes back on its own. A
 * failed login, billing or organization block is stored with a re-probe deadline but lasts until someone acts, so it
 * is listed with no `blockedUntil`. A refusal with account fallback off speaks for its one account, not the pool: it
 * keeps that account's own guidance and carries no pool detail.
 */
function accountPoolOf(pool: AllAccountsBlockedError, resetsAt: number | undefined) {
	if (pool.unavailableAccount !== undefined) return {};
	const accounts: AccountPoolBlockedAccount[] = pool.accounts.map((account) =>
		account.until === undefined || isUserActionBlock(account.reason)
			? { name: account.name, reason: account.reason }
			: { name: account.name, reason: account.reason, blockedUntil: account.until },
	);
	return accountPoolDetail(accounts, resetsAt);
}

/** The pool refusal behind `error`: the error itself or one it carries as `cause`, so wrapping never hides it. */
function poolRefusal(error: unknown): AllAccountsBlockedError | undefined {
	let current = error;
	for (let depth = 0; depth < CAUSE_DEPTH && current instanceof Error; depth++) {
		if (current instanceof AllAccountsBlockedError) return current;
		current = current.cause;
	}
	return undefined;
}

/**
 * The providerDiagnostic for an Anthropic Subscription turn failure (senpi#4672), mirroring the
 * chatgpt-subscription adapter (senpi#3771). A pool the extension refused locally is `auth` when every
 * account waits on a new login, and `rate_limit` with the soonest reset only when every account that can
 * come back on its own is rate-limited (senpi#3975); a pool held by billing, organization, or unknown blocks
 * gets no diagnostic, so a goal never parks on it. A classified SDK failure maps to its provider token. The result is revalidated against the closed vocabulary, so nothing else escapes.
 */
export function anthropicSubscriptionDiagnostic(error: unknown): ProviderDiagnostic | undefined {
	const pool = poolRefusal(error);
	if (pool !== undefined) {
		// A pin to an account that is no longer configured is a configuration error, not a limit: no diagnostic.
		if (pool.unavailableAccount?.configured === false) return undefined;
		if (pool.blockReason === "auth_error") {
			return sanitizeProviderDiagnostic({
				category: "auth",
				code: "account_pool_auth_blocked",
				evidence: "structured_code",
				...accountPoolOf(pool, undefined),
			});
		}
		if (pool.rateLimitedUntil === undefined) {
			// senpi#8286: nothing brings this pool back on its own, so its accounts and the one to unblock are named; it is
			// `unknown`, never a limit, so a goal still does not park on it. A refusal with no accounts has nothing to name.
			if (pool.accounts.length === 0) return undefined;
			return sanitizeProviderDiagnostic({
				category: "unknown",
				code: "account_pool_unavailable",
				evidence: "structured_code",
				...accountPoolOf(pool, undefined),
			});
		}
		return sanitizeProviderDiagnostic({
			category: "rate_limit",
			code: "account_pool_blocked",
			evidence: "structured_code",
			resetsAt: pool.rateLimitedUntil,
			...accountPoolOf(pool, pool.rateLimitedUntil),
		});
	}
	const original = error instanceof ClassifiedSdkError ? error.original : error;
	if (original instanceof Error && isThinkingBindingMismatchText(original.message)) {
		// senpi#5587: the API refused a replayed thinking block bound to a different conversation.
		return sanitizeProviderDiagnostic({
			category: "invalid_request",
			httpStatus: 400,
			code: "invalid_request_error",
			evidence: "structured_code",
		});
	}
	const kind = error instanceof ClassifiedSdkError ? error.classification.kind : classifySdkError(error).kind;
	const mapped = SDK_KIND_DIAGNOSTICS[kind];
	return mapped === undefined ? undefined : sanitizeProviderDiagnostic({ ...mapped, evidence: "structured_code" });
}
