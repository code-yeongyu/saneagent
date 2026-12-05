import { applyAccountOrder } from "@earendil-works/pi-ai/auth/pool/select";
import type { AccountLimits } from "../subscription-limits/limit-store.ts";

export type AccountStrategy = "cache-affine" | "fill-first" | "round-robin";

export function parseAccountStrategy(value: unknown, field: string): AccountStrategy | undefined {
	switch (value) {
		case undefined:
		case "cache-affine":
		case "fill-first":
		case "round-robin":
			return value;
		default:
			throw new Error(`${field} must be "cache-affine", "fill-first", or "round-robin"`);
	}
}

/** All strategies share the user's stored order; only cache-affine uses HRW as its base. */
export function orderAccounts<T extends { readonly name: string }>(
	accounts: readonly T[],
	ranked: readonly T[],
	accountOrder: readonly string[] | undefined,
	strategy: AccountStrategy = "cache-affine",
	offset = 0,
): T[] {
	switch (strategy) {
		case "cache-affine":
			return applyAccountOrder(accountOrder, ranked);
		case "fill-first":
			return applyAccountOrder(accountOrder, accounts);
		case "round-robin": {
			const ordered = applyAccountOrder(accountOrder, accounts);
			if (ordered.length === 0) return ordered;
			const start = offset % ordered.length;
			return [...ordered.slice(start), ...ordered.slice(0, start)];
		}
		default: {
			const unsupported: never = strategy;
			throw new Error(`Unknown account strategy: ${unsupported}`);
		}
	}
}

/** A reading of a window that names no reset stops counting this long after it was reported (senpi#5100). */
export const READING_WITHOUT_RESET_TTL_MS = 24 * 60 * 60_000;

function windowStillLive(resetsAt: string | undefined, reportedAt: string, now: number): boolean {
	if (resetsAt !== undefined) return !(Date.parse(resetsAt) <= now);
	return now - Date.parse(reportedAt) < READING_WITHOUT_RESET_TTL_MS;
}

/**
 * Reported usage is a preference, not a block. Preserve the normal order when no account has headroom, and ignore
 * windows that have already reset or whose reading has expired. `preferredAccount` (a session's held or resident
 * account) leads the order; `headroomMemory` (the account an earlier headroom skip moved the session to) only breaks
 * the tie among accounts with headroom when the order's own first account has none, so the user's order and a
 * failover's choice always win (senpi#5100).
 */
export function preferHeadroom<T extends { readonly name: string }>(
	ordered: readonly T[],
	provider: string,
	limits: readonly AccountLimits[],
	now: number,
	preferredAccount?: string,
	headroomMemory?: string,
): readonly T[] {
	const preferred = ordered.find((account) => account.name === preferredAccount);
	const normal =
		preferred === undefined ? ordered : [preferred, ...ordered.filter((account) => account !== preferred)];
	const nearLimit = new Set(
		limits
			.filter(
				(limit) =>
					limit.provider === provider &&
					limit.windows.some(
						(window) => window.usedPercent >= 95 && windowStillLive(window.resetsAt, limit.reportedAt, now),
					),
			)
			.map((limit) => limit.account),
	);
	const withHeadroom = normal.filter((account) => !nearLimit.has(account.name));
	if (withHeadroom.length === 0) return normal;
	if (withHeadroom[0] === normal[0]) return withHeadroom;
	const remembered = withHeadroom.find((account) => account.name === headroomMemory);
	return remembered === undefined
		? withHeadroom
		: [remembered, ...withHeadroom.filter((account) => account !== remembered)];
}
