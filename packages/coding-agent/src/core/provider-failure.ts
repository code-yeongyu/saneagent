import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	isClassifierRefusal,
	type Model,
	type ProviderDiagnostic,
	type ProviderDiagnosticCategory,
	PROVIDER_NOT_CONFIGURED_PREFIX,
	sanitizeProviderDiagnostic,
	stripTurnRetrySuppressionPrefix,
} from "@earendil-works/pi-ai";
import { type TransportTrustFailure, transportTrustFailure } from "../engine-trust/transport-failure.ts";
import { type FallbackModelLookup, parseFallbackSelector } from "./retry-fallback/chains.ts";

/**
 * `request_refused`: an `auth` failure on a credential that served a response moments before, so the
 * provider refused this request rather than the key (senpi#2491).
 * `model_unavailable`: an `unknown` failure the provider answered with HTTP 404, the status a model
 * endpoint returns for a model id this account cannot use (senpi#4578).
 * `policy_refusal`: the model declined the content under its provider's usage policy; the turn ends there,
 * no fallback model takes it, and the refused exchange leaves later requests (senpi#7989).
 */
export type ProviderFailureCategory =
	| ProviderDiagnosticCategory
	| "policy_refusal"
	| "request_refused"
	| "model_unavailable"
	| "sign_in_required";

/**
 * Structured failure of a turn that ended with a provider error, attached to `agent_end`.
 * Built only from the adapter-minted `ProviderDiagnostic` or sign-in cause, the runtime's typed served-credential
 * mark, and the auth-miss sentinel auth resolution throws before any request (`PROVIDER_NOT_CONFIGURED_PREFIX`);
 * provider message text is never read, except by `isClassifierRefusal` to recognize a policy block a lane delivered
 * untyped, and none of it is copied into the failure.
 * Every category, `unknown` included, carries a reason and an action.
 */
export interface ProviderFailure {
	readonly category: ProviderFailureCategory;
	/** Provider id of the failing request. */
	readonly provider: string;
	/** Local account labels requiring a new sign-in. */
	readonly accountNames?: readonly string[];
	/** Model id of the failing request (senpi#4328). */
	readonly model?: string;
	/**
	 * The provider and model the user selected, present (both) only when the failing request ran on
	 * another one: a fallback rung, or the route a virtual model picked (senpi#4328).
	 */
	readonly selectedProvider?: string;
	readonly selectedModel?: string;
	readonly httpStatus?: number;
	readonly code?: string;
	/** When the limit lifts (epoch ms), for a `quota` or `rate_limit` failure whose provider named it. */
	readonly resetsAt?: number;
	readonly reason: string;
	readonly action: string;
	/**
	 * Present when the request failed TLS chain verification while the engine runs on a fallback trust
	 * generation: the fallback reason and its repair action id (senpi#5244).
	 */
	readonly trust?: TransportTrustFailure;
}

const ACTIONS: Record<Exclude<ProviderFailureCategory, "unknown">, { reason: string; action: string }> = {
	auth: { reason: "the provider rejected the credentials", action: "re-authenticate the provider" },
	sign_in_required: { reason: "the provider requires a new sign-in", action: "sign in again with the provider" },
	policy_refusal: {
		reason: "the model declined this request under its provider's usage policy",
		action: "rephrase the request; it is left out of later requests, so the conversation can continue",
	},
	request_refused: {
		reason: "the provider refused this request, but the same key worked moments ago, so it may still be valid",
		action: "send the message again or choose another model; if it keeps failing, re-authenticate",
	},
	model_unavailable: {
		reason: "the model is not available for this account",
		action: "choose another model, or check that your plan or key includes this model",
	},
	rate_limit: { reason: "the provider is rate limiting requests", action: "retry later or set a fallback model" },
	quota: { reason: "the provider account is out of quota", action: "check the plan or credits" },
	context_limit: {
		reason: "the conversation is larger than the model's context",
		action: "compact or shorten the conversation",
	},
	invalid_request: {
		reason: "the provider could not accept this request",
		action: "send the message again; if it repeats, choose another model or start a new session",
	},
	provider_unavailable: { reason: "the provider is unavailable", action: "retry or switch provider" },
	network: { reason: "the connection to the provider failed", action: "check connectivity" },
};

/**
 * An `auth` failure rules out its provider for the rest of the fallback walk: every other model of that provider
 * goes through the same credential (senpi#7832), and a request-level refusal of a key that served moments ago
 * (senpi#2491) is no better. A fallback to another provider can still help.
 */
export function refusesProvider(message: AssistantMessage): boolean {
	return sanitizeProviderDiagnostic(message.providerDiagnostic)?.category === "auth";
}

/** An `auth` failure on a credential that served a response moments before: the request was refused, not the key. */
function isRequestLevelRefusal(message: AssistantMessage): boolean {
	return (
		message.credentialServedRecently === true &&
		sanitizeProviderDiagnostic(message.providerDiagnostic)?.category === "auth"
	);
}

/** The provider and model a turn was meant to run on. */
export interface SelectedModel {
	readonly provider: string;
	readonly model: string;
}

/**
 * The model the user selected for this turn: the original of an active fallback chain, else the
 * session model (which stays the virtual model when one routes the request).
 */
export function selectedModelOf(
	originalSelector: string | undefined,
	lookup: FallbackModelLookup,
	sessionModel: Model<Api> | undefined,
): SelectedModel | undefined {
	const original = originalSelector === undefined ? undefined : parseFallbackSelector(originalSelector, lookup);
	if (original !== undefined) return { provider: original.provider, model: original.id };
	return sessionModel === undefined ? undefined : { provider: sessionModel.provider, model: sessionModel.id };
}

export function describeProviderFailure(
	diagnostic: ProviderDiagnostic | undefined,
	provider: string,
	options: { readonly model?: string; readonly requestRefused?: boolean } = {},
): ProviderFailure {
	const category: ProviderFailureCategory = options.requestRefused
		? "request_refused"
		: diagnostic?.category === "unknown" && diagnostic.httpStatus === 404
			? "model_unavailable"
			: (diagnostic?.category ?? "unknown");
	const detail =
		category === "unknown"
			? {
					reason: "the provider returned an unexpected error",
					action: "send the message again; if it repeats, choose another model",
				}
			: ACTIONS[category];
	const resetsAt = diagnostic?.resetsAt;
	return {
		category,
		provider,
		...(options.model === undefined ? {} : { model: options.model }),
		...(diagnostic?.httpStatus === undefined ? {} : { httpStatus: diagnostic.httpStatus }),
		...(diagnostic?.code === undefined ? {} : { code: diagnostic.code }),
		...(resetsAt === undefined ? {} : { resetsAt }),
		...detail,
		...(category === "request_refused" ? { action: `${detail.action} ${provider}` } : {}),
		...(resetsAt === undefined
			? {}
			: {
					reason: `${detail.reason} until ${new Date(resetsAt).toLocaleString("en-US", {
						year: "numeric",
						month: "short",
						day: "numeric",
						hour: "numeric",
						minute: "2-digit",
						timeZoneName: "short",
					})}`,
				}),
	};
}

/**
 * The failure of a turn whose last assistant message ended with `stopReason: "error"`.
 * Absent on success, on abort, and on a local failure (`failureSource: "local"`), which no provider produced.
 */
export function providerFailureOf(
	messages: readonly AgentMessage[],
	selected?: SelectedModel,
): ProviderFailure | undefined {
	const last = messages.findLast((message) => message.role === "assistant");
	if (last === undefined || last.role !== "assistant" || last.stopReason !== "error") return undefined;
	if (last.failureSource === "local") return undefined;
	const diagnostic = sanitizeProviderDiagnostic(last.providerDiagnostic);
	const described: ProviderFailure = isClassifierRefusal(last)
		? { category: "policy_refusal", provider: last.provider, model: last.model, ...ACTIONS.policy_refusal }
		: last.errorCause?.type === "sign_in_required"
			? {
					category: "sign_in_required",
					provider: last.provider,
					model: last.model,
					accountNames: last.errorCause.accountNames,
					...ACTIONS.sign_in_required,
				}
			: (notConfiguredFailure(last) ??
				describeProviderFailure(diagnostic, last.provider, {
					model: last.model,
					requestRefused: isRequestLevelRefusal(last),
				}));
	const trust = transportTrustFailure(diagnostic);
	const failure = trust === undefined ? described : { ...described, trust };
	if (selected === undefined || (selected.provider === last.provider && selected.model === last.model)) {
		return failure;
	}
	return { ...failure, selectedProvider: selected.provider, selectedModel: selected.model };
}

/**
 * No request was sent: auth resolution found no API key or sign-in for the provider and threw its sentinel.
 * Without this the turn read as an `unknown` provider error with a resend step that cannot work (senpi#4329).
 */
function notConfiguredFailure(message: AssistantMessage): ProviderFailure | undefined {
	const text = stripTurnRetrySuppressionPrefix(message.errorMessage ?? "");
	if (!text.startsWith(PROVIDER_NOT_CONFIGURED_PREFIX)) return undefined;
	const provider = text.slice(PROVIDER_NOT_CONFIGURED_PREFIX.length).trim() || message.provider;
	return {
		category: "auth",
		provider: message.provider,
		model: message.model,
		reason: `no API key or sign-in is saved for ${provider}`,
		action: `connect ${provider} (sign in or add an API key), or choose another model`,
	};
}

export function formatProviderFailure(failure: ProviderFailure): string {
	const route = failure.model === undefined ? failure.provider : `${failure.model} on ${failure.provider}`;
	const selected =
		failure.selectedProvider === undefined || failure.selectedModel === undefined
			? ""
			: ` (selected: ${failure.selectedModel} on ${failure.selectedProvider})`;
	return `${route}${selected} failed: ${failure.reason}. Action: ${failure.action}.`;
}
