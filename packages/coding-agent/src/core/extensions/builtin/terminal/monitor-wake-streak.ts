/**
 * Session-wide pace of line-only monitor wakes. The first `wakeBudget` wakes since the last tool
 * call or user input go at the base rate; each later one waits twice the previous gap, up to the
 * pace of a persistent watch (one wake per `HOUR / wakesPerHour`). A busy watch is paced, never
 * muted: a text-only reply to a wake is how a model waits, so the streak slows wakes down and
 * never stops them. A quiet spell longer than twice the current gap ends the streak.
 */
import type { MonitorDeliverySettings } from "./settings.ts";

const HOUR_MS = 3_600_000;
const MAX_DOUBLINGS = 32;

type StreakSettings = Pick<MonitorDeliverySettings, "rateLimitMs" | "wakeBudget" | "wakesPerHour">;

export class WakeStreak {
	#count = 0;
	#lastWakeAt: number | undefined;

	/** Earliest time the next line-only wake may go; undefined while the streak is under budget. */
	nextLineWakeAt(now: number, settings: StreakSettings): number | undefined {
		if (this.#lastWakeAt === undefined) return undefined;
		if (now - this.#lastWakeAt > 2 * this.#gapAfter(this.#count, settings)) this.#count = 0;
		if (this.#count < settings.wakeBudget) return undefined;
		return this.#lastWakeAt + this.#gapAfter(this.#count, settings);
	}

	/** The paced gap that follows a line-only wake sent now; undefined while it is the base rate. */
	pacedGapAfterNextWake(settings: StreakSettings): number | undefined {
		const count = this.#count + 1;
		return count < settings.wakeBudget ? undefined : this.#gapAfter(count, settings);
	}

	/** A completion ends the streak; any other wake extends it. */
	record(now: number, completion: boolean): void {
		this.#lastWakeAt = now;
		this.#count = completion ? 0 : this.#count + 1;
	}

	reset(): void {
		this.#count = 0;
	}

	#gapAfter(count: number, settings: StreakSettings): number {
		if (count < settings.wakeBudget) return settings.rateLimitMs;
		const ceiling = Math.max(settings.rateLimitMs, Math.ceil(HOUR_MS / settings.wakesPerHour));
		const doublings = Math.min(count - settings.wakeBudget + 1, MAX_DOUBLINGS);
		return Math.min(ceiling, settings.rateLimitMs * 2 ** doublings);
	}
}
