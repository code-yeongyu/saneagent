import type { RunSlot } from "./failover.ts";

/**
 * How far away a rate-limit block may end and still get the all-cooling probe (senpi#5963). A per-minute
 * cooldown is worth one request to learn it lifted; a reset hours away (a weekly or 5-hour limit) is not, or a
 * loop that restarts processes would send one request per restart (senpi#3131).
 */
export const COOLING_PROBE_HORIZON_MS = 60 * 60_000;

function soonestCooling<TSlot extends RunSlot>(slots: readonly TSlot[], within: number): TSlot | undefined {
	return slots
		.filter((slot) => slot.blockReason === "rate_limit" && slot.blockedUntil !== undefined)
		.filter((slot) => (slot.blockedUntil ?? 0) <= within)
		.reduce<TSlot | undefined>(
			(best, slot) => (best === undefined || (slot.blockedUntil ?? 0) < (best.blockedUntil ?? 0) ? slot : best),
			undefined,
		);
}

/**
 * When every slot is cooling and this request has tried none, the rate-limited slot due back first still gets
 * the request if its block ends within {@link COOLING_PROBE_HORIZON_MS} (senpi#3771): a cooldown only predicts
 * when a limit lifts, so a slot still limited answers at once and is blocked again, and one that recovered serves
 * the turn and is cleared. A block ending further away is not probed; a limit the provider lifted early (a usage
 * reset the user redeemed) is redeemed by the user's explicit `/account <provider> reset <id>`, which the refusal
 * names.
 */
export function coolingProbe<TSlot extends RunSlot>(
	slots: readonly TSlot[],
	attempted: ReadonlySet<string>,
	now: number,
): TSlot[] {
	if (attempted.size > 0) return [];
	const soonest = soonestCooling(slots, now + COOLING_PROBE_HORIZON_MS);
	return soonest === undefined ? [] : [soonest];
}

export function soonestRetryAt(slots: readonly RunSlot[], now: number): number | undefined {
	const deadlines = slots
		.map((slot) => slot.blockedUntil)
		.filter((value): value is number => value !== undefined && value > now);
	return deadlines.length === 0 ? undefined : Math.min(...deadlines);
}

/**
 * A slot's due-back time as the reader's local clock shows it, followed by the ISO instant that the goal
 * provider-retry scan (`providerRetryAt`) and turn-end liveness read from this text (senpi#4329).
 */
function dueBack(epochMs: number): string {
	return `${localTime(epochMs)} (${new Date(epochMs).toISOString()})`;
}

function localTime(epochMs: number): string {
	return new Date(epochMs).toLocaleString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		timeZoneName: "short",
	});
}

function earlyLiftStep(slots: readonly RunSlot[], now: number, providerId: string | undefined): string {
	const withheld = soonestCooling(slots, Number.POSITIVE_INFINITY);
	if (providerId === undefined || withheld?.blockedUntil === undefined) return "";
	if (withheld.blockedUntil <= now + COOLING_PROBE_HORIZON_MS) return "";
	return ` If the limit was lifted early, run /account ${providerId} reset ${withheld.name} to try that account now.`;
}

/**
 * Why the request had nowhere to go: each slot it could not use, with its reason and the time it is
 * due back, so a refusal is never a bare "no slots" that only a re-login seemed to fix (senpi#2081).
 * It ends with the one step that works: wait for the first slot due back, or reconnect when none is
 * due back on its own (senpi#4329), plus the explicit reset when a far-off limit was not probed (senpi#5963).
 */
export function noSlotsMessage(slots: readonly RunSlot[], now: number, providerId?: string): string {
	const blocked = slots.map((slot) => {
		const reason = slot.blockReason ?? "blocked";
		if (slot.blockedUntil !== undefined && slot.blockedUntil > now) {
			return `${slot.name} (${reason} until ${dueBack(slot.blockedUntil)})`;
		}
		return reason === "account_disabled"
			? `${slot.name} (account_disabled until re-login)`
			: `${slot.name} (${reason})`;
	});
	const firstBack = soonestRetryAt(slots, now);
	const step =
		firstBack === undefined
			? "Sign in again or add a new API key for this provider, or choose another model."
			: `Wait until ${localTime(firstBack)}, or choose another model.${earlyLiftStep(slots, now, providerId)}`;
	return blocked.length === 0
		? `No credential slots available. ${step}`
		: `No credential slots available: ${blocked.join(", ")}. ${step}`;
}
