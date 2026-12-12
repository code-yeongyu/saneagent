import { createHash } from "node:crypto";
import { activeModelBlockUntil, pruneModelBlocks } from "../../../credential-pool/model-scope.ts";
import { roundRobinState } from "../../../credential-pool/round-robin-state.ts";
import { type AccountStrategy, orderAccounts, preferHeadroom } from "../../../credential-pool/selection-order.ts";
import { subscriptionLimits } from "../../../subscription-limits/limit-store.ts";
import { usageShowsCapacity } from "../../../subscription-limits/usage-capacity.ts";
import type { AccountSlot } from "./accounts.ts";

export const DEFAULT_AFFINITY_KEY = "claude-sdk-oauth-default";

export type AffinityOptions = {
	affinityKey?: string;
	sessionId?: string;
	pinnedAccount?: string;
	/** Where `pinnedAccount` came from, so guidance for an unusable pin says where to change it. */
	pinSource?: PinSource;
	/**
	 * The account this session's SDK transcript lives under. It is kept while it can serve, so the
	 * session does not move accounts and re-send its whole conversation (senpi#2891).
	 */
	preferredAccount?: string;
	/** When false, a blocked pin, resident account, or HRW winner is never skipped. */
	readonly accountFallback?: boolean;
	/** The user's account order (senpi#3591): tried after the pin and the session's own account, before HRW. */
	accountOrder?: readonly string[];
	readonly accountStrategy?: AccountStrategy;
	/** For new sessions only, prefer a similarly used weekly window that resets within 24 hours. */
	readonly weeklyResetTieBreak?: boolean;
	now?: number;
	/** The requested model; an account blocked only for another model stays eligible for it. */
	model?: string;
};

/**
 * The one account a request may use when account fallback is off (senpi#3465): its name, and whether it
 * is still configured. A pin or a session's resident account can name an account that was later removed.
 */
export type UnavailableAccount = {
	readonly name: string;
	readonly configured: boolean;
	/** Set when the account is a pin: a CLI or settings pin outranks `/claude-account pin`, so that advice would do nothing. */
	readonly pinnedBy?: PinSource;
};

/** The origin of an account pin, highest precedence first (`resolveClaudeAccountPin`). */
export type PinSource = "cli" | "settings" | "stored";

/** One pool member's state when the pool refused a request: why it is out, and until when. */
export type BlockedAccountState = {
	readonly name: string;
	readonly reason: string;
	readonly until: number | undefined;
};

function describeAccountState(state: BlockedAccountState): string {
	const until = state.until === undefined ? "re-login" : new Date(state.until).toISOString();
	const login = state.reason === "auth_error" ? ` (run /login anthropic-subscription for ${state.name})` : "";
	return `${state.name}: ${state.reason} until ${until}${login}`;
}

export class AllAccountsBlockedError extends Error {
	readonly soonestUnblockAt: number | undefined;
	/**
	 * Set only when EVERY candidate is auth-blocked, so the guidance asks for a
	 * re-login (omo#8383). A pool where any account waits on a deadline (a rate
	 * limit, a usage reset, a model limit) recovers on its own at
	 * `soonestUnblockAt`, and calling it an auth failure made that temporary
	 * block look permanent (senpi#2081).
	 */
	readonly blockReason: "auth_error" | undefined;
	/**
	 * The requested model when a usage limit on that model, not the accounts, is
	 * what blocks it somewhere: the message then names the model, so the fallback
	 * chain moves only this model and keeps the provider for the others.
	 */
	readonly limitedModel: string | undefined;
	/** Set only when account fallback is off, so the guidance names that account instead of the whole pool. */
	readonly unavailableAccount: UnavailableAccount | undefined;
	/** Every candidate's state, so the error names which account needs /login and which waits on a reset (senpi#4671). */
	readonly accounts: readonly BlockedAccountState[];
	/**
	 * When the pool waits only on rate limits, the soonest of them; else undefined (senpi#3975). Accounts out
	 * for billing, organization, or authentication cannot serve until someone acts, so they are not counted;
	 * every other account must be rate-limited (account-wide or on the requested model), and an unknown block
	 * is not a rate limit. A billing deadline is a re-probe time, never the pool's reset.
	 */
	readonly rateLimitedUntil: number | undefined;

	constructor(
		soonestUnblockAt: number | undefined,
		blockReason?: "auth_error",
		limitedModel?: string,
		unavailableAccount?: UnavailableAccount,
		accounts: readonly BlockedAccountState[] = [],
		rateLimitedUntil?: number,
	) {
		const until = soonestUnblockAt === undefined ? undefined : new Date(soonestUnblockAt).toISOString();
		const summary =
			limitedModel !== undefined && until !== undefined
				? `All Anthropic Subscription accounts have hit the usage limit for model ${limitedModel} until ${until}.`
				: until === undefined
					? "All Anthropic Subscription accounts are blocked until re-login."
					: `All Anthropic Subscription accounts are blocked until ${until}.`;
		super(accounts.length === 0 ? summary : `${summary} Accounts: ${accounts.map(describeAccountState).join("; ")}.`);
		this.accounts = accounts;
		this.limitedModel = limitedModel;
		this.name = "AllAccountsBlockedError";
		this.soonestUnblockAt = soonestUnblockAt;
		this.blockReason = blockReason;
		this.unavailableAccount = unavailableAccount;
		this.rateLimitedUntil = rateLimitedUntil;
	}
}

export function getAffinityKey(options: Pick<AffinityOptions, "affinityKey" | "sessionId">): string {
	return options.affinityKey ?? options.sessionId ?? DEFAULT_AFFINITY_KEY;
}

function score(key: string, accountName: string): bigint {
	return createHash("sha256").update(`${key}\0${accountName}`).digest().readBigUInt64BE(0);
}

/**
 * Session-stable HRW ordering preserves Claude prompt-cache locality while moving
 * only the sessions that rendezvous with a newly added or removed account.
 */
export function rendezvousOrder(key: string, accounts: readonly AccountSlot[]): AccountSlot[] {
	return [...accounts]
		.map((account) => ({ account, score: score(key, account.name) }))
		.sort((left, right) => (right.score > left.score ? 1 : right.score < left.score ? -1 : 0))
		.map(({ account }) => account);
}

/** Account-level block for selection; an auth block with no deadline or a passed one is re-probed (senpi#3264). */
export function isAccountBlocked(account: Pick<AccountSlot, "blockedUntil">, now: number): boolean {
	return account.blockedUntil !== undefined && account.blockedUntil > now;
}

/** Whether the account can serve `model` now: no account-level block and no live block on that model. */
export function isBlockedFor(account: AccountSlot, now: number, model?: string): boolean {
	return isAccountBlocked(account, now) || activeModelBlockUntil(account.modelBlocks, model, now) !== undefined;
}

/**
 * A usage-limit block the account's own usage, read after the block was stored, contradicts: the provider lifted
 * the limit before the reset it stated (senpi#6536). Auth, billing and organization blocks need the user, so only
 * a rate-limit block lifts this way.
 */
export function isLimitLiftedEarly(
	account: Pick<AccountSlot, "name" | "blockReason" | "blockedAt" | "blockedUntil">,
	now: number,
): boolean {
	if (account.blockReason !== "rate_limit" || account.blockedAt === undefined) return false;
	if (account.blockedUntil === undefined || account.blockedUntil <= now) return false;
	const limits = subscriptionLimits
		.snapshot()
		.find((entry) => entry.provider === "anthropic-subscription" && entry.account === account.name);
	return limits !== undefined && usageShowsCapacity(limits, account.blockedAt, now);
}

/**
 * Removes elapsed blocks, auth blocks included: an auth block lasts until its
 * re-probe time (senpi#3264), and one persisted before re-probe times existed
 * has no expiry and clears at once, so the next request probes the account.
 * A limit block newer usage contradicts is removed too (senpi#6536).
 */
export function clearExpiredBlocks(accounts: readonly AccountSlot[], now = Date.now()): AccountSlot[] {
	return accounts.map((account) => {
		let available = account;
		if (
			(account.blockReason !== undefined && (account.blockedUntil === undefined || account.blockedUntil <= now)) ||
			isLimitLiftedEarly(account, now)
		) {
			const {
				blockedUntil: _blockedUntil,
				blockReason: _blockReason,
				blockedAt: _blockedAt,
				authVerdict: _authVerdict,
				...rest
			} = account;
			available = rest;
		}
		if (available.modelBlocks === undefined) return available;
		const { modelBlocks, ...rest } = available;
		const live = pruneModelBlocks(modelBlocks, now);
		return live === undefined ? rest : { ...rest, modelBlocks: live };
	});
}

function selectUnblocked(
	accounts: readonly AccountSlot[],
	options: AffinityOptions,
	now: number,
	roundRobinOffset = 0,
): AccountSlot | undefined {
	const pinned =
		options.pinnedAccount === undefined
			? undefined
			: accounts.find((account) => account.name === options.pinnedAccount);
	if (pinned && !isBlockedFor(pinned, now, options.model)) return pinned;
	const preferred =
		options.preferredAccount === undefined
			? undefined
			: accounts.find((account) => account.name === options.preferredAccount);
	const usable = orderAccounts(
		accounts,
		rendezvousOrder(getAffinityKey(options), accounts),
		options.accountOrder,
		options.accountStrategy,
		roundRobinOffset,
	).filter((account) => !isBlockedFor(account, now, options.model));
	return preferHeadroom(
		usable,
		"anthropic-subscription",
		subscriptionLimits.snapshot(),
		now,
		preferred?.name,
		undefined,
		options.weeklyResetTieBreak === true && (options.accountOrder === undefined || options.accountOrder.length === 0),
	)[0];
}

function unblockAt(account: AccountSlot, now: number, model: string | undefined): number | undefined {
	const accountUntil =
		account.blockedUntil !== undefined && account.blockedUntil > now ? account.blockedUntil : undefined;
	const modelUntil = activeModelBlockUntil(account.modelBlocks, model, now);
	if (accountUntil === undefined) return modelUntil;
	return modelUntil === undefined ? accountUntil : Math.max(accountUntil, modelUntil);
}

function soonestUnblockAt(
	accounts: readonly AccountSlot[],
	now: number,
	model: string | undefined,
): number | undefined {
	const candidates = accounts
		.map((account) => unblockAt(account, now, model))
		.filter((value): value is number => value !== undefined);
	return candidates.length === 0 ? undefined : Math.min(...candidates);
}

/** Account blocks that need the user (top-up, organization access, a new login), not a wait. */
const OUT_OF_POOL_REASONS: ReadonlySet<string> = new Set(["billing", "org_not_allowed", "auth_error"]);

/** Whether a block needs the user to act: its deadline is a re-probe time, never when the account is back. */
export function isUserActionBlock(reason: string): boolean {
	return OUT_OF_POOL_REASONS.has(reason);
}

function poolRateLimitedUntil(
	accounts: readonly AccountSlot[],
	now: number,
	model: string | undefined,
): number | undefined {
	const waiting = accounts.filter(
		(account) => !(isAccountBlocked(account, now) && OUT_OF_POOL_REASONS.has(account.blockReason ?? "")),
	);
	const resets: number[] = [];
	for (const account of waiting) {
		const rateLimited = isAccountBlocked(account, now)
			? account.blockReason === "rate_limit"
			: activeModelBlockUntil(account.modelBlocks, model, now) !== undefined;
		const until = unblockAt(account, now, model);
		if (!rateLimited || until === undefined) return undefined;
		resets.push(until);
	}
	return resets.length === 0 ? undefined : Math.min(...resets);
}

function limitedModel(accounts: readonly AccountSlot[], now: number, model: string | undefined): string | undefined {
	const modelOnly = accounts.some(
		(account) =>
			!isAccountBlocked(account, now) && activeModelBlockUntil(account.modelBlocks, model, now) !== undefined,
	);
	return modelOnly ? model : undefined;
}

/** Selects a pinned, resident, or strategy-ranked account; only round-robin holds a distribution cursor. */
export function selectAccount(accounts: readonly AccountSlot[], requestedOptions: AffinityOptions = {}): AccountSlot {
	// A request without an affinity key takes a fresh turn, as on every lane; a pinned request or one with account
	// fallback off reads the cursor without taking a turn (senpi#5100).
	const turnKey = requestedOptions.affinityKey ?? requestedOptions.sessionId;
	const roundRobin =
		requestedOptions.accountStrategy !== "round-robin"
			? undefined
			: requestedOptions.pinnedAccount !== undefined || requestedOptions.accountFallback === false
				? roundRobinState.peek("anthropic-subscription", turnKey)
				: roundRobinState.session("anthropic-subscription", turnKey);
	const options =
		roundRobin?.account !== undefined && requestedOptions.preferredAccount === undefined
			? { ...requestedOptions, preferredAccount: roundRobin.account }
			: requestedOptions;
	const now = options.now ?? Date.now();
	let candidates = accounts;
	let unavailableAccount: UnavailableAccount | undefined;
	if (options.accountFallback === false) {
		const name =
			options.pinnedAccount ??
			options.preferredAccount ??
			orderAccounts(
				accounts,
				rendezvousOrder(getAffinityKey(options), accounts),
				options.accountOrder,
				options.accountStrategy,
				roundRobin?.offset,
			)[0]?.name;
		candidates = accounts.filter((account) => account.name === name);
		const pinnedBy = options.pinnedAccount !== undefined ? options.pinSource : undefined;
		if (name !== undefined)
			unavailableAccount = {
				name,
				configured: candidates.length > 0,
				...(pinnedBy === undefined ? {} : { pinnedBy }),
			};
	}
	const selected = selectUnblocked(candidates, options, now, roundRobin?.offset);
	if (selected) {
		if (roundRobin !== undefined) roundRobin.account = selected.name;
		return selected;
	}

	// A stale persisted rate-limit entry must not dead-end the pool. Retry once
	// against the cleared view before reporting the earliest available account.
	const cleared = clearExpiredBlocks(candidates, now);
	const afterClear = selectUnblocked(cleared, options, now, roundRobin?.offset);
	if (afterClear) {
		if (roundRobin !== undefined) roundRobin.account = afterClear.name;
		return afterClear;
	}
	throw new AllAccountsBlockedError(
		soonestUnblockAt(candidates, now, options.model),
		candidates.length > 0 && candidates.every((account) => account.blockReason === "auth_error")
			? "auth_error"
			: undefined,
		limitedModel(candidates, now, options.model),
		unavailableAccount,
		candidates.map((account) => ({
			name: account.name,
			reason: account.blockReason ?? (isAccountBlocked(account, now) ? "blocked" : "model_limit"),
			until: unblockAt(account, now, options.model),
		})),
		poolRateLimitedUntil(candidates, now, options.model),
	);
}
