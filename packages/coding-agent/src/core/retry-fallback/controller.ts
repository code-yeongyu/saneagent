import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, clampThinkingLevel, type Model } from "@earendil-works/pi-ai";
import { fastSiblingOption } from "../fast-model-pair.ts";
import { type CandidateFilters, firstUsableCandidate, type UsableCandidate } from "./candidates.ts";
import {
	baseSelector,
	canonicalizeFallbackChains,
	type FallbackChains,
	type FallbackSelector,
	formatSelector,
	parseFallbackSelector,
	resolveChainKey,
	rungSelector,
} from "./chains.ts";
import { subscribeProviderAccountEvents } from "../extensions/builtin/anthropic-subscription/account-events.ts";
import { CircuitProbes } from "./circuit-probes.ts";
import type {
	ActiveFallbackState,
	CircuitFailure,
	FallbackReason,
	FallbackRungRefusal,
	RetryFallbackControllerDeps,
} from "./controller-types.ts";
import { releaseOnCredentialChange, releaseOnLimitReset } from "./credential-recovery.ts";
import type { AccountLimits } from "../subscription-limits/limit-store.ts";
import { pinAfterSwitch } from "./pin.ts";
import type { FallbackRevertPolicy } from "./settings.ts";
import { isPureNetworkTransient } from "./transient-network.ts";
import { type UsageLimitScopeProbe, UnusableEntries } from "./unusable.ts";
import { type UsageLimitScope, usageLimitScope } from "./usage-limit.ts";

export type { ActiveFallbackState, FallbackRungRefusal, RetryFallbackControllerDeps } from "./controller-types.ts";

export class RetryFallbackController {
	private readonly deps: RetryFallbackControllerDeps;
	private readonly triedSelectors = new Set<string>();
	private state: ActiveFallbackState | undefined;
	private lastExhaustedChainKey: string | undefined;
	// A fallback forced by a network blip serves out its turn; only the next turn boundary reverts it.
	private heldForNetworkBlip = false;
	// The model a network blip just failed on: none of its rungs is tried in that walk (senpi#3344).
	private blipModel: string | undefined;
	// The model a configuration error just failed on: none of its rungs is tried in that walk, rescans included
	// (senpi#8557). Another thinking level of a model the route does not serve fails the same way.
	private configFailedModel: string | undefined;
	// Entries this session itself saw fail out of a chain: only these (or an entry spent for everyone)
	// may move the session off its model at a turn boundary (senpi#3467).
	private readonly ownFailures = new Set<string>();
	// Conservatively skip the refused provider for this turn: this synchronous scan cannot resolve
	// asynchronously prepared request credentials, including per-model endpoints or keys (senpi#2491).
	private readonly refusedProviders = new Set<string>();
	// Rungs the switch refused during this turn's walks, so exhaustion can say why (senpi#3447).
	private readonly refusals: FallbackRungRefusal[] = [];
	private readonly unusable: UnusableEntries;
	readonly probes: CircuitProbes;
	// Content-keyed memo of canonicalizeFallbackChains. Provider-error handling calls
	// canTryFallback/nextCandidate several times per error; without this each call
	// re-expands bare selectors and re-probes registry eligibility over the full
	// model set. Keying on the serialized chains content means an unchanged config
	// reuses the canonical result, while a chains edit invalidates immediately.
	// Registry mutations without a chains change are not tracked here; they are rare
	// and in practice coincide with a settings reload that replaces the chains object.
	private canonicalCache: { key: string; chains: FallbackChains } | undefined;

	constructor(deps: RetryFallbackControllerDeps) {
		this.deps = deps;
		this.probes = new CircuitProbes(deps.circuits);
		this.unusable = new UnusableEntries(deps.cooldowns, deps.registry);
	}

	get activeState(): Readonly<ActiveFallbackState> | undefined {
		return this.state;
	}

	get exhaustedChainKey(): string | undefined {
		return this.lastExhaustedChainKey;
	}

	/** The weekly-limit family hold on `model`, while it lasts (senpi#5596). */
	heldFamily(model: Model<Api>): { readonly family: string; readonly errorMessage: string } | undefined {
		return this.unusable.heldFamily(model);
	}

	/** The families a no-family limit was confirmed on before it held the whole provider (senpi#5596). */
	widenedFamiliesOf(provider: string): readonly string[] | undefined {
		return this.unusable.widenedFamiliesOf(provider);
	}

	get turnRefusals(): readonly FallbackRungRefusal[] {
		return [...this.refusals];
	}

	isProviderSpent(provider: string): boolean {
		return this.unusable.isProviderSpent(provider);
	}

	accountError(provider: string): string | undefined {
		return this.unusable.accountError(provider);
	}

	/** Whether `model`'s account, or the upstream serving it, is held by a usage limit or billing failure. */
	isSpent(model: Pick<Model<Api>, "provider" | "id">): boolean {
		return this.unusable.isSpent(model);
	}

	/** The failure text of the hold that rules `model` out, if one does. */
	spentError(model: Pick<Model<Api>, "provider" | "id">): string | undefined {
		return this.unusable.spentError(model);
	}

	accountResetAt(provider: string): number | undefined {
		return this.unusable.accountResetAt(provider);
	}

	releaseGuessedAccountHold(provider: string): boolean {
		return this.unusable.releaseGuessedAccountHold(provider);
	}

	releaseAccountHold(provider: string): boolean {
		return this.unusable.releaseAccountHold(provider);
	}

	releaseAccountHoldShownServable(provider: string, usage: readonly AccountLimits[]): boolean {
		return this.unusable.releaseAccountHoldShownServable(provider, usage);
	}

	resetTurn(): void {
		this.triedSelectors.clear();
		this.refusedProviders.clear();
		this.refusals.length = 0;
		this.lastExhaustedChainKey = undefined;
	}

	clear(): void {
		this.state = undefined;
		this.heldForNetworkBlip = false;
		this.canonicalCache = undefined;
		this.resetTurn();
	}

	private canonicalChains(): FallbackChains {
		const chains = this.deps.getSettings().chains;
		const key = JSON.stringify(chains);
		if (this.canonicalCache?.key === key) return this.canonicalCache.chains;
		const canonical = canonicalizeFallbackChains(chains, this.deps.registry);
		this.canonicalCache = { key, chains: canonical };
		return canonical;
	}

	/**
	 * `refusedProvider`: a provider the failure being decided rules out (a request-level refusal or
	 * a spent account) before the walk records it.
	 */
	canTryFallback(refusedProvider?: string): boolean {
		return this.nextCandidate(false, false, refusedProvider) !== undefined;
	}

	/**
	 * Whether a model configuration error may hop: only with `retry.modelConfigFallback` on, and only onto a rung that
	 * is another provider or another model id. The same model at another thinking level would fail the same way, so
	 * this scans with the exclusion `tryFallback({ modelConfig: true })` applies to its whole walk.
	 */
	canHopModelConfigFailure(refusedProvider?: string): boolean {
		const current = this.deps.getCurrentSelector();
		if (!this.deps.getSettings().modelConfigFallback || !current) return false;
		this.configFailedModel = formatSelector(current.model);
		try {
			return this.nextCandidate(false, false, refusedProvider) !== undefined;
		} finally {
			this.configFailedModel = undefined;
		}
	}

	/**
	 * Whether a chain exists for the current model at all, regardless of whether
	 * a candidate is usable right now. `canTryFallback()` answers the latter and
	 * goes false on cooldown or exhaustion, so it cannot tell a UI "you never
	 * configured a chain" apart from "the chain is spent".
	 */
	hasConfiguredChain(): boolean {
		const current = this.deps.getCurrentSelector();
		if (!current) return false;
		const chains = this.canonicalChains();
		return (
			resolveChainKey(
				current.model,
				current.thinkingLevel,
				chains,
				fastSiblingOption(this.deps.registry, current.model),
			) !== undefined
		);
	}

	/**
	 * Revert to the chain's original model at a boundary. Under the default `turn` policy a
	 * fallback ends with its turn: every turn boundary returns to the original whatever its
	 * cooldown or hold, and a continuation inside the turn keeps the fallback (senpi#7989).
	 * The staying policies: `cooldown-expiry` reverts unpinned state once the original selector
	 * is no longer suppressed and is still usable; pinned state and `never` hold the fallback
	 * model. One exception outranks both the cooldown and the policy: a
	 * fallback that is itself known unusable (billing or an account limit) while the
	 * original is not is never where the session rests (senpi#2376). An original that is
	 * itself still held (an account usage limit with the reset it named, which can outlast
	 * the circuit's 30-minute ceiling) is not restored before that hold ends (senpi#3347).
	 * At a turn boundary, a changed credential on the original's provider first releases
	 * its billing pin and parks (senpi#4099).
	 */
	async maybeRestorePrimary(boundary: "turn" | "continuation" = "turn"): Promise<boolean> {
		const revertPolicy = this.deps.getSettings().revertPolicy;
		const heldForNetworkBlip = this.heldForNetworkBlip && boundary === "continuation";
		if (boundary === "turn") this.heldForNetworkBlip = false;
		const state = this.state;
		const current = this.deps.getCurrentSelector();
		if (!state || !current) return false;
		const selector = parseFallbackSelector(state.originalSelector, this.deps.registry);
		const model = selector && this.deps.registry.find(selector.provider, selector.id);
		if (!model) return false;
		if (revertPolicy === "turn") {
			if (boundary !== "turn" || !this.deps.isAuthAvailable(model.provider)) return false;
			return await this.revertTo(model, state, current, false);
		}
		if (boundary === "turn") await releaseOnCredentialChange(state, model, this.deps, this.unusable);
		releaseOnLimitReset(state, model, this.deps, this.unusable);
		if (state.pinned || !this.deps.isAuthAvailable(model.provider)) return false;
		const stranded = this.unusable.isUnusable(current.model) && !this.unusable.isUnusable(model);
		if (
			!stranded &&
			(heldForNetworkBlip || this.unusable.isUnusable(model) || !this.originalRecovered(state, revertPolicy))
		)
			return false;
		return await this.revertTo(model, state, current, stranded);
	}

	private async revertTo(
		model: Model<Api>,
		state: ActiveFallbackState,
		current: { model: Model<Api>; thinkingLevel?: ThinkingLevel },
		stranded: boolean,
	): Promise<true> {
		// User override wins: only restore the original thinking level when the
		// current level still equals the level the fallback switch applied. A manual
		// setThinkingLevel clears lastAppliedThinkingLevel (see noteManualThinkingLevel).
		const thinking =
			current.thinkingLevel === state.lastAppliedThinkingLevel
				? (state.originalThinkingLevel ?? current.thinkingLevel ?? "off")
				: (current.thinkingLevel ?? "off");
		await this.switchOrRelease(model, thinking, "fallback-revert");
		const from = formatSelector(current.model);
		this.state = undefined;
		const cause = stranded ? ({ cause: "fallback-unusable" } as const) : {};
		const trigger = stranded ? { trigger: "fallback-unusable" } : {};
		this.deps.logger.info("fallback_reverted", { from, to: state.originalSelector, ...trigger });
		this.deps.emit({ type: "retry_fallback_reverted", from, to: state.originalSelector, ...cause });
		return true;
	}

	private originalRecovered(state: ActiveFallbackState, revertPolicy: FallbackRevertPolicy): boolean {
		if (revertPolicy !== "cooldown-expiry") return false;
		const originalSelector = state.originalSelector;
		// The original rung may be parked by its own hard error while the model as a whole is not.
		const original = parseFallbackSelector(originalSelector, this.deps.registry);
		if (
			original &&
			state.originalThinkingLevel !== undefined &&
			this.deps.cooldowns.isSuppressed(rungSelector({ ...original, thinkingLevel: state.originalThinkingLevel }))
		)
			return false;
		// An entry the breaker tracks recovers on the circuit's clock; the per-session
		// cooldown only governs entries the breaker never opened (hard errors, breaker off).
		const suppressed = this.probes.governs(originalSelector)
			? this.probes.isOpen(originalSelector)
			: this.deps.cooldowns.isSuppressed(originalSelector);
		return !suppressed && this.probes.admit(originalSelector) !== "open";
	}

	/**
	 * A user-driven setThinkingLevel makes the current level a deliberate choice,
	 * so the revert restore-rule must no longer treat it as fallback-applied.
	 */
	noteManualThinkingLevel(): void {
		if (this.state) this.state.lastAppliedThinkingLevel = undefined;
	}

	/** A user-driven model change abandons the fallback window entirely. */
	clearForManualModelChange(model: Model<Api>): void {
		if (this.state) {
			this.deps.logger.info("fallback_cleared_manual", { selector: formatSelector(model) });
		}
		this.state = undefined;
		this.heldForNetworkBlip = false;
		this.ownFailures.delete(formatSelector(model));
		this.deps.cooldowns.clearModel(formatSelector(model));
		this.unusable.clear(model);
		this.probes.release();
		this.deps.circuits?.close(formatSelector(model));
	}

	/**
	 * A login or an explicit block reset on `provider` makes the account and
	 * model holds it earned stale, so the restore guard stops waiting out a reset that may no longer apply.
	 */
	noteProviderAccountsChanged(provider: string): void {
		this.unusable.clearProvider(provider, this.deps.registry.getAll());
	}

	/**
	 * A response this session got from `selector` succeeded: the entry serves it again (senpi#3467),
	 * and the usage-limit holds that response disproves are released (senpi#4577).
	 */
	noteServed(selector: string): void {
		this.ownFailures.delete(selector);
		this.probes.accept(selector);
		const slash = selector.indexOf("/");
		if (slash > 0)
			this.emitScopeProbe(
				this.unusable.noteServed({
					provider: selector.slice(0, slash),
					id: selector.slice(slash + 1).split(":")[0] ?? "",
				}),
			);
	}

	private emitScopeProbe(probe: UsageLimitScopeProbe | undefined): void {
		if (probe === undefined) return;
		this.deps.logger.info("usage_limit_scope_probe", { ...probe });
		this.deps.emit({ type: "usage_limit_scope_probe", ...probe });
	}

	/**
	 * Records a failure that makes the entry unusable for every session - billing
	 * or quota exhaustion, or a transient failure that spent its budget or failed a
	 * half-open probe - independent of whether a fallback candidate remains.
	 */
	noteHealthFailure(model: Model<Api>, thinkingLevel: ThinkingLevel | undefined, failure: CircuitFailure): void {
		this.emitScopeProbe(this.unusable.note(model, failure));
		if (!this.managedChainKey({ model, thinkingLevel })) return;
		// A pure network fault is the transport's, not the model's: it never opens the shared circuit (senpi#3306).
		if (isPureNetworkTransient(failure.errorMessage)) return;
		this.ownFailures.add(formatSelector(model));
		this.probes.noteFailure(formatSelector(model), failure);
	}

	/**
	 * Turn-boundary skip: when the current entry's circuit is open because this session
	 * saw it fail (and has not been served by it since), or because its account is spent
	 * for everyone, move to the next closed entry without spending a request on it. A
	 * sibling's bare failure or Retry-After never moves this session (senpi#3467). With no
	 * closed entry left the current one stays and probes, so the chain never refuses a
	 * turn; a half-open current entry is claimed for this session. Under the `turn` policy
	 * a turn always starts on the chosen model, so the skip never moves it (senpi#7989).
	 */
	async rerouteAroundOpenCircuit(): Promise<boolean> {
		const current = this.deps.getCurrentSelector();
		if (!this.deps.circuits || !current) return false;
		const currentBase = formatSelector(current.model);
		// A half-open entry is still claimed as this session's single probe whoever opened it.
		if (this.probes.admit(currentBase) !== "open" || this.deps.getSettings().revertPolicy === "turn") return false;
		// Another session's bare failure says this entry was slow for that session, not that it is
		// down for this one: a session that never failed on it keeps its model and finds out itself.
		if (!this.ownFailures.has(currentBase) && !this.probes.isExhausted(currentBase)) return false;
		const candidate = this.nextCandidate(false, true);
		if (!candidate || candidate.circuitOpen) return false;
		this.deps.logger.info("circuit_open_skip", { selector: currentBase });
		await this.applyCandidate(current, candidate, "transient");
		return true;
	}

	async tryFallback(
		reason: FallbackReason,
		failure: { errorMessage?: string; retryAfterMs?: number; refusedProvider?: string; modelConfig?: boolean },
		failureObserved = true,
	): Promise<boolean> {
		if (failure.refusedProvider !== undefined) this.refusedProviders.add(failure.refusedProvider);
		const current = this.deps.getCurrentSelector();
		const blip = reason === "transient" && isPureNetworkTransient(failure.errorMessage);
		this.blipModel = blip && current ? formatSelector(current.model) : undefined;
		this.configFailedModel = failure.modelConfig && current ? formatSelector(current.model) : undefined;
		try {
			return await this.walkFallback(reason, failure, failureObserved);
		} finally {
			this.blipModel = undefined;
			this.configFailedModel = undefined;
		}
	}

	private async walkFallback(
		reason: FallbackReason,
		failure: { errorMessage?: string; retryAfterMs?: number },
		failureObserved: boolean,
	): Promise<boolean> {
		const current = this.deps.getCurrentSelector();
		// A network blip that outlasted the same-model retries may fall back for this turn, but it
		// leaves no cooldown or open circuit on the primary, so the next turn boundary reverts (senpi#3306).
		const networkBlip = reason === "transient" && isPureNetworkTransient(failure.errorMessage);
		// Only a transient failure that spent its budget opens the shared circuit
		// here; billing/quota exhaustion is recorded at the failure itself (see
		// noteHealthFailure) so the final chain entry opens too.
		if (failureObserved && current && reason === "transient")
			this.noteHealthFailure(current.model, current.thinkingLevel, failure);
		if (failureObserved && current) this.emitScopeProbe(this.unusable.note(current.model, failure));
		// A weekly limit that named no family held only the failing family (senpi#5596): report it as that model's
		// limit, so the switch never claims the account's other models were skipped.
		const scopeOfText = current
			? this.unusable.scope(current.model, failure.errorMessage)
			: usageLimitScope(failure.errorMessage);
		const limit =
			scopeOfText === "account" &&
			current &&
			!this.unusable.isProviderSpent(current.model.provider) &&
			this.unusable.heldFamily(current.model)
				? "model"
				: scopeOfText;
		// A model-wide park (transient, billing) can rule out the current model's other rungs, so the
		// walk re-scans after noting it; the first scan logs only when no re-scan follows.
		const modelWidePark = !networkBlip && failureObserved && (reason === "transient" || reason === "billing");
		let candidate = this.nextCandidate(false, !modelWidePark);
		if (!current || !candidate) {
			if (modelWidePark) this.nextCandidate(false, true);
			return false;
		}
		const currentBase = formatSelector(current.model);
		if (
			!networkBlip &&
			failureObserved &&
			(reason === "transient" || reason === "hard-error" || reason === "billing")
		) {
			// A hard error is charged to the rung that failed (a level the model rejects, or any
			// non-retryable failure there), so it parks only that rung and a
			// later rung of the same model stays reachable; a transient or billing failure parks the
			// whole model, which is unhealthy at every level (senpi#3311). A network blip parks
			// nothing (senpi#3306).
			const parked =
				reason === "hard-error"
					? rungSelector({
							provider: current.model.provider,
							id: current.model.id,
							thinkingLevel: current.thinkingLevel,
						})
					: currentBase;
			this.deps.cooldowns.note(parked, failure);
			this.deps.logger.info("cooldown_noted", { selector: parked, errorMessage: failure.errorMessage });
		}
		if (modelWidePark) candidate = this.nextCandidate(false, true);
		// A rung the switch itself refuses does not end the walk: the next rung may fit (senpi#2894).
		while (candidate) {
			try {
				await this.applyCandidate(current, candidate, reason, limit);
				this.heldForNetworkBlip ||= networkBlip;
				return true;
			} catch (error) {
				if (!this.deps.isCandidateRefusal?.(error)) throw error;
				this.triedSelectors.add(rungSelector(candidate.selector));
				this.refusals.push({
					model: formatSelector(candidate.model),
					detail: error instanceof Error ? error.message : String(error),
				});
				this.skip(formatSelector(candidate.model), "refused");
			}
			candidate = this.nextCandidate(false, true);
		}
		return false;
	}

	private async applyCandidate(
		current: { model: Model<Api>; thinkingLevel?: ThinkingLevel },
		candidate: { chainKey: string } & UsableCandidate,
		reason: FallbackReason,
		limit?: UsageLimitScope,
	): Promise<void> {
		const prior = this.state;
		const holdPrimary = prior?.pinned === true || this.deps.getSettings().revertPolicy === "never";
		if (
			prior &&
			!holdPrimary &&
			baseSelector(candidate.selector) === prior.originalSelector &&
			(candidate.selector.thinkingLevel === undefined ||
				candidate.selector.thinkingLevel === prior.originalThinkingLevel)
		) {
			this.probes.admit(baseSelector(candidate.selector));
			await this.revertTo(
				candidate.model,
				prior,
				current,
				this.unusable.isUnusable(current.model) && !this.unusable.isUnusable(candidate.model),
			);
			this.triedSelectors.add(rungSelector(candidate.selector));
			return;
		}
		const thinking = this.selectThinking(candidate.selector, candidate.model, current.thinkingLevel);
		this.probes.admit(baseSelector(candidate.selector));
		await this.switchOrRelease(candidate.model, thinking, "fallback");
		this.triedSelectors.add(rungSelector(candidate.selector));
		const from = formatSelector(current.model);
		const to = formatSelector(candidate.model);
		const recoveryRevision = prior
			? prior.recoveryRevision
			: await this.deps.recoveryRevision?.(current.model.provider);
		const revertPolicy = this.deps.getSettings().revertPolicy;
		const pin = pinAfterSwitch(prior, { from, fromProvider: current.model.provider, reason, limit, revertPolicy });
		// A new billing pin from a usage limit lasts until the reset the limit stated, when it named one (senpi#4085).
		const pinnedUntil =
			pin.pinnedByBilling && prior?.pinnedByBilling !== true
				? (this.deps.cooldowns.statedResetAt(from) ?? this.unusable.accountResetAt(current.model.provider))
				: prior?.pinnedUntil;
		this.state = {
			...(recoveryRevision === undefined ? {} : { recoveryRevision }),
			chainKey: candidate.chainKey,
			originalThinkingLevel: prior?.originalThinkingLevel ?? current.thinkingLevel,
			lastAppliedThinkingLevel: thinking,
			...pin,
			...(pinnedUntil === undefined ? {} : { pinnedUntil }),
		};
		const scope = revertPolicy === "turn" ? "turn" : "session";
		const limited = limit === undefined ? {} : { limit };
		const applied = { from, to, chainKey: candidate.chainKey, reason, scope, ...limited } as const;
		this.deps.logger.info("fallback_applied", applied);
		this.deps.emit({ type: "retry_fallback_applied", ...applied });
	}

	/**
	 * The chain governing `current`, when fallback is enabled. An active episode's chain wins over the
	 * rung's own chain, so the walk continues down the chain it started on: Opus 5.5 -> Fable 5.2 -> Kimi
	 * never detours through Fable's own chain, and a Fable session that reached Opus 5.5 never takes
	 * Opus 5.5's chain off Anthropic (senpi#6699). Outside an episode the model's own chain governs.
	 */
	private managedChainKey(current: { model: Model<Api>; thinkingLevel?: ThinkingLevel }): string | undefined {
		if (!this.deps.getSettings().modelFallback) return undefined;
		const chains = this.canonicalChains();
		const active = this.state?.chainKey;
		if (active && chains[active]) return active;
		const own = resolveChainKey(
			current.model,
			current.thinkingLevel,
			chains,
			fastSiblingOption(this.deps.registry, current.model),
		);
		return own && chains[own] ? own : undefined;
	}

	private nextCandidate(
		reserve = true,
		logDecision = reserve,
		refusedProvider?: string,
	): ({ chainKey: string } & UsableCandidate) | undefined {
		const current = this.deps.getCurrentSelector();
		if (!this.deps.getSettings().modelFallback || !current) return undefined;
		// Models without an explicitly configured chain do not enter an implicit fallback lane.
		const chainKey = this.managedChainKey(current);
		const entries = chainKey ? this.canonicalChains()[chainKey] : undefined;
		if (!chainKey || !entries) {
			if (logDecision) this.deps.logger.debug("no_chain", { selector: formatSelector(current.model) });
			return undefined;
		}
		const state = this.state;
		const holdPrimary = state?.pinned === true || this.deps.getSettings().revertPolicy === "never";
		const original = state && parseFallbackSelector(state.originalSelector, this.deps.registry);
		const originalRung = original && rungSelector({ ...original, thinkingLevel: state?.originalThinkingLevel });
		const filters: CandidateFilters = {
			registry: this.deps.registry,
			tried: this.triedSelectors,
			isSuppressed: (base) => this.deps.cooldowns.isSuppressed(base),
			isAuthAvailable: (provider) => this.deps.isAuthAvailable(provider),
			isCircuitOpen: (base) => this.deps.circuits?.isOpen(base) ?? false,
			isSpent: (selector) => this.unusable.isSpent(selector),
			isProviderRefused: (provider) => provider === refusedProvider || this.refusedProviders.has(provider),
			skippedModel: (base) =>
				base === this.configFailedModel ? "model-config" : base === this.blipModel ? "network-blip" : undefined,
			skip: (raw, skipReason) => this.skip(raw, skipReason),
		};
		let candidate = firstUsableCandidate(entries, current, filters);
		// Only the original head may wrap, once per turn, and only once it has
		// actually recovered: its circuit closed (or free for this session to
		// claim as the half-open probe) and no session cooldown still holding it
		// (Retry-After, a usage-limit reset window). A circuit still open does not
		// wrap and never becomes an all-open probe; pins, deliberate "never"
		// selections and spent heads never wrap (senpi#3302 review).
		if (!candidate && state && !holdPrimary) {
			const model = original && this.deps.registry.find(original.provider, original.id);
			if (model && !this.unusable.isUnusable(model)) {
				candidate = firstUsableCandidate([originalRung ?? state.originalSelector], current, {
					...filters,
					// An open circuit suppresses instead of probing: the breaker's own
					// probe schedule, not this wrap, re-opens the road to that head.
					isSuppressed: (base) => filters.isSuppressed(base) || this.probes.isOpen(base),
					isCircuitOpen: () => false,
				});
			}
		}
		if (candidate) {
			if (reserve) this.triedSelectors.add(rungSelector(candidate.selector));
			return { chainKey, ...candidate };
		}
		this.lastExhaustedChainKey = chainKey;
		if (logDecision) this.deps.logger.info("candidates_exhausted", { chainKey });
		return undefined;
	}

	private async switchOrRelease(
		model: Model<Api>,
		thinking: ThinkingLevel,
		reason: "fallback" | "fallback-revert",
	): Promise<void> {
		try {
			await this.deps.switchModel(model, thinking, reason);
		} catch (error) {
			this.probes.release();
			throw error;
		}
	}

	private selectThinking(
		selector: FallbackSelector,
		model: Model<Api>,
		inherited: ThinkingLevel | undefined,
	): ThinkingLevel {
		const requested = selector.thinkingLevel ?? inherited ?? "off";
		// Canonical clamp walks to the NEAREST supported level. Picking the highest
		// supported level instead would escalate an "off" request to max reasoning on
		// always-on fallback models.
		return clampThinkingLevel(model, requested);
	}

	private skip(candidate: string, skipReason: string): void {
		this.deps.logger.debug("candidate_skipped", { candidate, skipReason });
	}
}

/** Only explicit account remedies invalidate holds; health and listing notices do not. */
export function followProviderAccountChanges(
	controller: Pick<RetryFallbackController, "noteProviderAccountsChanged">,
): () => void {
	return subscribeProviderAccountEvents((event) => {
		if (event.type === "accounts_changed" && event.remedy !== undefined)
			controller.noteProviderAccountsChanged(event.provider);
	});
}
