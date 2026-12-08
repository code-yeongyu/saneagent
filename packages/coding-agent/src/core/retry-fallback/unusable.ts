import type { Api, Model } from "@earendil-works/pi-ai";
import type { CandidateRegistry } from "./candidates.ts";
import { isHealthExhaustionFailure } from "./circuit-probes.ts";
import type { CircuitFailure } from "./controller-types.ts";
import type { SelectorCooldowns } from "./cooldown.ts";
import { rateLimitModelFamily } from "../credential-pool/model-scope.ts";
import { isBillingErrorMessage } from "./billing.ts";
import { failureUpstream, modelUpstream } from "./upstream.ts";
import { type UsageLimitScope, usageLimitScope } from "./usage-limit.ts";
import type { AccountLimits } from "../subscription-limits/limit-store.ts";
import { accountsWithCapacity } from "../subscription-limits/usage-capacity.ts";

type ModelRef = Pick<Model<Api>, "provider" | "id">;

// A weekly window binds the account (seven_day) or one family (seven_day_opus/...); the text alone cannot tell.
const WEEKLY_LIMIT = /\bweekly\b[^.]*\blimit\b/i;
const MODEL_FAMILY = /(?:^|[^a-z])(opus|sonnet|haiku|fable|mythos)(?:[^a-z]|$)/i;

/** The model family a model id belongs to, when it names one. */
function modelFamilyOf(modelId: string): string | undefined {
	return MODEL_FAMILY.exec(modelId)?.[1]?.toLowerCase();
}

/** A once-per-provider check of a limit that named no family (senpi#5596). */
export type UsageLimitScopeProbe = {
	readonly provider: string;
	readonly heldFamily: string;
	readonly probeFamily: string;
	readonly outcome: "served" | "widened";
};

/**
 * Chain entries this session has seen refuse to serve for a reason retrying cannot
 * fix within the cooldown: an account-wide usage limit or billing failure (every
 * model on that provider is out) or a model-scoped limit/exhaustion (that entry is
 * out). Backed by the session's selector cooldowns under namespaced keys, so it is
 * runtime-only and expires on the same injected clock as every other suppression.
 *
 * An account-scoped failure that names an upstream vendor, on a provider whose
 * models come from several vendors (a gateway), holds only that provider's models
 * of that vendor (senpi#4577). A response the provider serves is proof against the
 * holds it contradicts, so `noteServed` releases them.
 */
export class UnusableEntries {
	private readonly cooldowns: SelectorCooldowns;
	private readonly registry: CandidateRegistry;
	private readonly accountErrors = new Map<string, string>();
	/** Wall-clock time each provider's account hold began: only usage reported after it can lift it (senpi#6536). */
	private readonly accountHeldSince = new Map<string, number>();
	/** Providers whose limit named no family: the family it hit, awaiting one request on another family. */
	private readonly pendingProbes = new Map<string, string>();
	private readonly widenedFamilies = new Map<string, readonly string[]>();
	private readonly familyErrors = new Map<string, string>();
	/** The failure text behind each gateway upstream hold (senpi#4577). */
	private readonly upstreamErrors = new Map<string, string>();

	constructor(cooldowns: SelectorCooldowns, registry: CandidateRegistry) {
		this.cooldowns = cooldowns;
		this.registry = registry;
	}

	/**
	 * Who `errorMessage` binds on `model`: `model` for a model-scoped limit and for an upstream hold on a gateway (its
	 * other upstreams still serve), `account` for a provider-wide hold, undefined when it is no usage limit.
	 */
	scope(model: ModelRef, errorMessage: string | undefined): UsageLimitScope | undefined {
		const scope = usageLimitScope(errorMessage);
		return scope === "account" && this.upstreamOf(model, errorMessage) !== undefined ? "model" : scope;
	}

	note(model: Model<Api>, failure: CircuitFailure): UsageLimitScopeProbe | undefined {
		const scope = usageLimitScope(failure.errorMessage);
		const family = modelFamilyOf(model.id);
		// A subscription limit that names no family may bind only this family: hold it and let one request on
		// another family decide, instead of marking every model of the account spent (senpi#5596).
		if (
			scope === "account" &&
			family !== undefined &&
			failure.errorMessage !== undefined &&
			WEEKLY_LIMIT.test(failure.errorMessage) &&
			!isBillingErrorMessage(failure.errorMessage) &&
			rateLimitModelFamily(failure.errorMessage) === undefined
		) {
			const held = this.pendingProbes.get(model.provider);
			if (held === undefined || held === family) {
				this.pendingProbes.set(model.provider, family);
				this.cooldowns.note(familyKey(model.provider, family), failure);
				this.familyErrors.set(familyKey(model.provider, family), failure.errorMessage);
				return undefined;
			}
			this.pendingProbes.delete(model.provider);
			this.widenedFamilies.set(model.provider, [held, family]);
			this.noteAccount(model.provider, failure);
			this.accountErrors.set(model.provider, failure.errorMessage);
			return { provider: model.provider, heldFamily: held, probeFamily: family, outcome: "widened" };
		}
		if (scope === "account") {
			const upstream = this.upstreamOf(model, failure.errorMessage);
			if (upstream !== undefined) {
				const key = upstreamKey(model.provider, upstream);
				this.cooldowns.note(key, failure);
				if (failure.errorMessage) this.upstreamErrors.set(key, failure.errorMessage);
				return undefined;
			}
			this.noteAccount(model.provider, failure);
			if (failure.errorMessage) this.accountErrors.set(model.provider, failure.errorMessage);
		} else if (scope === "model" || isHealthExhaustionFailure(failure.errorMessage)) {
			this.cooldowns.note(entryKey(model), failure);
		}
		return undefined;
	}

	/**
	 * A response served on `model` disproves its account hold, its upstream's hold, its family's hold and its own
	 * exhaustion mark (senpi#4577); holds on other providers and on the provider's other upstreams, families and models
	 * stay. A pending family probe on another family resolves as served (senpi#5596); one on the served family itself is
	 * retired, since that family's hold is released.
	 */
	noteServed(model: ModelRef): UsageLimitScopeProbe | undefined {
		const held = this.pendingProbes.get(model.provider);
		const family = modelFamilyOf(model.id);
		if (held === undefined || family === undefined) {
			this.releaseServed(model, family);
			return undefined;
		}
		this.pendingProbes.delete(model.provider);
		const probe =
			family === held
				? undefined
				: ({ provider: model.provider, heldFamily: held, probeFamily: family, outcome: "served" } as const);
		this.releaseServed(model, family);
		return probe;
	}

	/** The weekly-limit family hold on `model`, while it lasts (senpi#5596). */
	heldFamily(model: Model<Api>): { readonly family: string; readonly errorMessage: string } | undefined {
		const family = modelFamilyOf(model.id);
		if (family === undefined) return undefined;
		const key = familyKey(model.provider, family);
		const errorMessage = this.familyErrors.get(key);
		return errorMessage !== undefined && this.cooldowns.isSuppressed(key) ? { family, errorMessage } : undefined;
	}

	/** The two families a no-family limit was confirmed on before it widened to the account. */
	widenedFamiliesOf(provider: string): readonly string[] | undefined {
		return this.isProviderSpent(provider) ? this.widenedFamilies.get(provider) : undefined;
	}

	/** The provider's whole account is held: none of its models serve. */
	isProviderSpent(provider: string): boolean {
		return this.cooldowns.isSuppressed(accountKey(provider));
	}

	/** The account or the gateway upstream serving `model` is held (senpi#4577). */
	isSpent(model: ModelRef): boolean {
		return this.spentKey(model) !== undefined;
	}

	accountError(provider: string): string | undefined {
		return this.isProviderSpent(provider) ? this.accountErrors.get(provider) : undefined;
	}

	/** The failure text of the account or upstream hold that rules `model` out, if one does. */
	spentError(model: ModelRef): string | undefined {
		const key = this.spentKey(model);
		if (key === undefined) return undefined;
		return key === accountKey(model.provider) ? this.accountErrors.get(model.provider) : this.upstreamErrors.get(key);
	}

	/** Wall-clock time the provider said its account limit resets; undefined when the hold is a guessed default. */
	accountResetAt(provider: string): number | undefined {
		return this.cooldowns.statedResetAt(accountKey(provider));
	}

	/**
	 * Drops an account hold whose length was a guessed default, so the next request asks the provider again
	 * (senpi#5568). A hold with a reset the provider stated is kept. Returns whether a hold was dropped.
	 */
	releaseGuessedAccountHold(provider: string): boolean {
		if (this.accountResetAt(provider) !== undefined) return false;
		return this.releaseAccountHold(provider);
	}

	/**
	 * Drops the provider's account hold when usage one of its accounts reported after the hold began shows it can
	 * serve again: the provider lifted the limit before the reset it stated (senpi#6536). Returns whether one was dropped.
	 */
	releaseAccountHoldShownServable(provider: string, usage: readonly AccountLimits[]): boolean {
		const since = this.accountHeldSince.get(provider);
		if (since === undefined || !this.isProviderSpent(provider)) return false;
		if (accountsWithCapacity(usage, provider, since, this.cooldowns.wallClock()).length === 0) return false;
		return this.releaseAccountHold(provider);
	}

	/** Drops the provider's account hold, whatever its length; returns whether one was held (senpi#5590). */
	releaseAccountHold(provider: string): boolean {
		if (!this.isProviderSpent(provider)) return false;
		this.clearAccount(provider);
		this.clearFamilyHolds(provider);
		return true;
	}

	isUnusable(model: Model<Api>): boolean {
		const family = modelFamilyOf(model.id);
		return (
			this.isSpent(model) ||
			this.cooldowns.isSuppressed(entryKey(model)) ||
			(family !== undefined && this.cooldowns.isSuppressed(familyKey(model.provider, family)))
		);
	}

	clear(model: Model<Api>): void {
		// A deliberate model selection allows the user to probe after reauth/reset.
		this.cooldowns.clear(entryKey(model));
		this.clearAccount(model.provider);
		this.clearUpstreamHolds(model.provider);
		this.clearFamilyHolds(model.provider);
	}

	/** The provider's accounts changed (a login, an added or re-authorized account): every hold it earned is stale. */
	clearProvider(provider: string, models: readonly Model<Api>[]): void {
		this.clearAccount(provider);
		for (const model of models) {
			if (model.provider === provider) this.cooldowns.clear(entryKey(model));
		}
		this.clearUpstreamHolds(provider);
		this.clearFamilyHolds(provider);
	}

	private noteAccount(provider: string, failure: CircuitFailure): void {
		this.cooldowns.note(accountKey(provider), failure);
		this.accountHeldSince.set(provider, this.cooldowns.wallClock());
	}

	private clearAccount(provider: string): void {
		this.cooldowns.clear(accountKey(provider));
		this.accountErrors.delete(provider);
		this.accountHeldSince.delete(provider);
	}

	private releaseServed(model: ModelRef, family: string | undefined): void {
		this.cooldowns.clear(entryKey(model));
		this.clearAccount(model.provider);
		const upstream = modelUpstream(model.id);
		if (upstream !== undefined) {
			this.cooldowns.clear(upstreamKey(model.provider, upstream));
			this.upstreamErrors.delete(upstreamKey(model.provider, upstream));
		}
		if (family !== undefined) {
			this.cooldowns.clear(familyKey(model.provider, family));
			this.familyErrors.delete(familyKey(model.provider, family));
		}
	}

	private spentKey(model: ModelRef): string | undefined {
		const account = accountKey(model.provider);
		if (this.cooldowns.isSuppressed(account)) return account;
		const upstream = modelUpstream(model.id);
		if (upstream === undefined) return undefined;
		const key = upstreamKey(model.provider, upstream);
		return this.cooldowns.isSuppressed(key) ? key : undefined;
	}

	/** The upstream an account-scoped failure binds on a multi-upstream provider, or undefined for the whole account. */
	private upstreamOf(model: ModelRef, errorMessage: string | undefined): string | undefined {
		const named = errorMessage === undefined ? undefined : failureUpstream(errorMessage);
		if (named === undefined || modelUpstream(model.id) !== named) return undefined;
		// Only a model positively identified as another vendor's proves a gateway; an unrecognized id may share the account.
		const served = this.registry.getAll().some((entry) => {
			if (entry.provider !== model.provider) return false;
			const upstream = modelUpstream(entry.id);
			return upstream !== undefined && upstream !== named;
		});
		return served ? named : undefined;
	}

	private clearUpstreamHolds(provider: string): void {
		const prefix = upstreamKey(provider, "");
		for (const key of [...this.upstreamErrors.keys()]) {
			if (!key.startsWith(prefix)) continue;
			this.cooldowns.clear(key);
			this.upstreamErrors.delete(key);
		}
	}

	/** A family hold and its pending probe go wherever the provider's own holds go (senpi#5596). */
	private clearFamilyHolds(provider: string): void {
		const prefix = familyKey(provider, "");
		for (const key of [...this.familyErrors.keys()]) {
			if (!key.startsWith(prefix)) continue;
			this.cooldowns.clear(key);
			this.familyErrors.delete(key);
		}
		this.pendingProbes.delete(provider);
		this.widenedFamilies.delete(provider);
	}
}

function accountKey(provider: string): string {
	// This is a provider-name approximation, not resolved credential/account identity: a failure that names no upstream
	// holds every model behind the provider name. Pooled slots can reset earlier than the last surfaced account error;
	// a response the provider serves, or an explicit /model selection, releases it.
	return `account:${provider}`;
}

function upstreamKey(provider: string, upstream: string): string {
	return `upstream:${provider}:${upstream}`;
}

function familyKey(provider: string, family: string): string {
	return `family:${provider}:${family}`;
}

function entryKey(model: ModelRef): string {
	return `exhausted:${model.provider}/${model.id}`;
}
