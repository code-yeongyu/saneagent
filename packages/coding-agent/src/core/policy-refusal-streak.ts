/**
 * Whether a session's history, not its newest input, is what a provider's policy classifier refuses (senpi#8003).
 *
 * A refused turn already leaves model context (senpi#7989), so the request after it carries the earlier history plus
 * the new input. When that request is refused too, on the same model, for a different input, with no answered turn in
 * between, the history is the likely cause: the session is blocked by its history. No time window applies.
 */
export const BLOCKED_BY_HISTORY_REFUSALS = 2;

/** The `session_hold` key that holds automatic turns while the history is refused. */
export const BLOCKED_BY_HISTORY_HOLD_KEY = "blocked-by-history";

export interface RefusedTurn {
	/** `provider/model` of the request the provider refused. */
	readonly model: string;
	/** The user input that started the refused turn. */
	readonly input: string;
	/** When the refusal ended the turn (ISO). */
	readonly at: string;
}

export interface BlockedByHistory {
	readonly model: string;
	readonly refusals: number;
	/** When the first refusal of the streak ended its turn (ISO). */
	readonly since: string;
}

export type PolicyRefusalScope = "input" | "context";

export class PolicyRefusalStreak {
	private model: string | undefined;
	private lastInput: string | undefined;
	private refusals = 0;
	private since: string | undefined;

	/** A turn a policy refusal ended; returns the scope that refusal is reported with. */
	refused(turn: RefusedTurn): PolicyRefusalScope {
		if (this.model !== turn.model || this.refusals === 0) {
			this.model = turn.model;
			this.refusals = 1;
			this.since = turn.at;
		} else if (turn.input !== this.lastInput) {
			this.refusals += 1;
		}
		this.lastInput = turn.input;
		return this.blocked === undefined ? "input" : "context";
	}

	/** An answered turn, a model change or a fresh session ends the streak. */
	reset(): void {
		this.model = undefined;
		this.lastInput = undefined;
		this.refusals = 0;
		this.since = undefined;
	}

	get blocked(): BlockedByHistory | undefined {
		if (this.model === undefined || this.since === undefined || this.refusals < BLOCKED_BY_HISTORY_REFUSALS)
			return undefined;
		return { model: this.model, refusals: this.refusals, since: this.since };
	}
}
