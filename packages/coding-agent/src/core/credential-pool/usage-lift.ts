import { subscriptionLimits } from "../subscription-limits/limit-store.ts";
import { usageShowsCapacity } from "../subscription-limits/usage-capacity.ts";
import type { CredentialSlotState } from "./state-store.ts";

/**
 * Whether a pooled account's stored rate-limit block is contradicted by its own usage, read after the block was
 * recorded: the provider lifted the limit before the reset it stated, for example a reset credit the user redeemed
 * (senpi#3803; the Claude lane's rule from senpi#6536). A reading still at a limit, an error, or one older than the
 * block says nothing, and a block stored before `blockedAt` existed cannot be compared, so it stays.
 */
export function usageLiftsPoolBlock(
	providerId: string,
	account: string,
	state: Pick<CredentialSlotState, "blockReason" | "blockedAt" | "blockedUntil"> | undefined,
	now: number,
): boolean {
	if (state?.blockReason !== "rate_limit" || state.blockedAt === undefined) return false;
	if (state.blockedUntil === undefined || state.blockedUntil <= now) return false;
	const limits = subscriptionLimits
		.snapshot()
		.find((entry) => entry.provider === providerId && entry.account === account);
	return limits !== undefined && usageShowsCapacity(limits, state.blockedAt, now);
}

/**
 * The slot's health as selection and listings read it: a block usage lifted is left out, so the next request uses the
 * account and its success clears the stored block. Model-scoped blocks, the lease and the history stay.
 */
export function withoutUsageLiftedBlock(
	providerId: string,
	account: string,
	state: CredentialSlotState | undefined,
	now: number,
): CredentialSlotState | undefined {
	if (state === undefined || !usageLiftsPoolBlock(providerId, account, state, now)) return state;
	const { blockedUntil: _until, blockReason: _reason, blockedAt: _at, usageLimit: _pause, ...rest } = state;
	return rest;
}
