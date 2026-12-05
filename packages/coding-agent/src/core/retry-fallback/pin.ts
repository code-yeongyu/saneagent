import type { ActiveFallbackState, FallbackReason } from "./controller-types.ts";
import type { FallbackRevertPolicy } from "./settings.ts";
import type { UsageLimitScope } from "./usage-limit.ts";

type PinProvenance = Pick<ActiveFallbackState, "originalSelector" | "pinnedByBilling" | "pinned">;

/**
 * Pin provenance after one fallback switch away from `from`. Under the default `turn` policy nothing
 * pins: every fallback ends with its turn (senpi#7989). Under a staying policy billing pins only when
 * the ORIGINAL cannot recover: the failure hit that model, or the whole account the original lives on.
 * Billing on a fallback target from another account says nothing about the original, which failed for
 * a different reason, so it must not hold the session there (senpi#2376).
 */
export function pinAfterSwitch(
	prior: PinProvenance | undefined,
	switch_: {
		from: string;
		fromProvider: string;
		reason: FallbackReason;
		limit: UsageLimitScope | undefined;
		revertPolicy: FallbackRevertPolicy;
	},
): PinProvenance {
	const originalSelector = prior?.originalSelector ?? switch_.from;
	const billingHitsOriginal =
		switch_.revertPolicy !== "turn" &&
		switch_.reason === "billing" &&
		(switch_.from === originalSelector ||
			(switch_.limit === "account" && originalSelector.startsWith(`${switch_.fromProvider}/`)));
	const pinnedByBilling = prior?.pinnedByBilling === true || billingHitsOriginal;
	return { originalSelector, pinnedByBilling, pinned: pinnedByBilling };
}
