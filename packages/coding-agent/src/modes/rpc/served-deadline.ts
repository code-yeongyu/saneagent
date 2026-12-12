/**
 * A deadline charged for time the event loop could run, not wall clock (senpi#7168).
 *
 * A plain timer armed before a loop stall fires in the timers phase right after the stall, before the poll phase
 * delivers bytes the peer sent in time. So on fire this deadline first yields one turn (`setImmediate` runs after
 * poll), then extends one slice when the timer fired late - the loop could not run - or when the yield delivered
 * input. It measures its own lateness instead of reading another ticker's ledger, which may not have run yet.
 * Extensions are bounded by count and by a wall-clock ceiling, so a silent peer is always refused.
 */
export const SERVED_DEADLINE_LATE_MS = 100;
export const SERVED_DEADLINE_MAX_EXTENSIONS = 3;
export const SERVED_DEADLINE_CEILING_MS = 30_000;

export function armServedDeadline(
	sliceMs: number,
	/** A counter that moves whenever the guarded exchange consumes input. */
	progress: () => number,
	expire: () => void,
): () => void {
	const startedAt = performance.now();
	let extensions = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let turn: ReturnType<typeof setImmediate> | undefined;
	const arm = (): void => {
		const dueAt = performance.now() + sliceMs;
		timer = setTimeout(() => {
			const late = performance.now() - dueAt > SERVED_DEADLINE_LATE_MS;
			const before = progress();
			turn = setImmediate(() => judge(late || progress() !== before));
			turn.unref();
		}, sliceMs);
		timer.unref();
	};
	const judge = (extend: boolean): void => {
		const withinCeiling = performance.now() - startedAt < SERVED_DEADLINE_CEILING_MS;
		if (extend && extensions < SERVED_DEADLINE_MAX_EXTENSIONS && withinCeiling) {
			extensions++;
			arm();
			return;
		}
		expire();
	};
	arm();
	return () => {
		clearTimeout(timer);
		if (turn) clearImmediate(turn);
	};
}
