import type { SessionHold } from "../../core/engine-turn-hold.ts";
import type { BlockedByHistory } from "../../core/policy-refusal-streak.ts";

export const SESSION_ROW_HOLD_KEYS = {
	session_hold: ["interrupted-run", "session_hold"],
	inherited_hold: ["inherited_hold"],
	unattended: ["unattended", "closing", "host-drain"],
	run_fence: [],
	blocked_by_history: ["blocked-by-history"],
} as const satisfies Record<SessionHold["kind"], readonly string[]>;

type PublicKind = Exclude<keyof typeof SESSION_ROW_HOLD_KEYS, "run_fence">;
export interface SessionRowHold {
	readonly kind: PublicKind;
	readonly key: (typeof SESSION_ROW_HOLD_KEYS)[PublicKind][number] | "other";
	readonly since?: string;
	readonly queueDepth: number;
	/** `blocked_by_history` only: which model refuses the history, how often, since when (senpi#8003). */
	readonly data?: BlockedByHistory;
}

const isoOrUndefined = (value: unknown): string | undefined => {
	const ms = typeof value === "string" && value.length <= 27 ? Date.parse(value) : NaN;
	return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : undefined;
};

/** Copy only the bounded public fields; restored ledger data is otherwise private. */
function blockedByHistoryData(data: unknown): BlockedByHistory | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const { model, refusals, since } = data as Record<string, unknown>;
	const at = isoOrUndefined(since);
	if (typeof model !== "string" || model.length > 256 || !Number.isSafeInteger(refusals) || at === undefined)
		return undefined;
	return { model, refusals: refusals as number, since: at };
}

/**
 * A run fence alone does not pause the session. Report the hold a peer cannot release first; a history the model
 * refuses holds automatic turns only, so a person's or parent's hold outranks it.
 */
export function sessionRowHold(holds: readonly SessionHold[], pending: () => number): SessionRowHold | undefined {
	const hold =
		holds.find(
			({ kind, key }) => kind === "inherited_hold" || (kind === "session_hold" && key !== "interrupted-run"),
		) ??
		holds.find(({ kind }) => kind === "session_hold") ??
		holds.find(({ kind }) => kind === "blocked_by_history") ??
		holds.find(({ kind }) => kind === "unattended");
	if (!hold || hold.kind === "run_fence") return undefined;
	const { kind, key, since, data } = hold;
	const family =
		kind === "session_hold" && typeof key === "string" && /^session_hold:[0-9]{1,16}$/.test(key)
			? "session_hold"
			: key;
	const publicKey = SESSION_ROW_HOLD_KEYS[kind].find((literal) => literal === family);
	const at = isoOrUndefined(since);
	const history = kind === "blocked_by_history" ? blockedByHistoryData(data) : undefined;
	return {
		kind,
		key: publicKey ?? "other",
		...(at === undefined ? {} : { since: at }),
		queueDepth: pending(),
		...(history === undefined ? {} : { data: history }),
	};
}
