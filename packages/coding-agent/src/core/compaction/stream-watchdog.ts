/**
 * Idle watchdog for compaction summarization streams.
 *
 * A provider connection can stall — open but silent — for far longer than any
 * user will wait, and compaction previously had no bound at all: the session
 * sat on "Compacting…" until ESC aborted it. The agent loop's main-turn
 * reader already has this shape of protection (`StreamIdleTimeoutError` in
 * packages/agent); this brings the same guarantee to summarization requests.
 */

export class StreamIdleTimeoutError extends Error {
	readonly idleTimeoutMs: number;
	constructor(idleTimeoutMs: number) {
		super(`Summarization stream stalled: no provider events for ${idleTimeoutMs}ms; treating the request as dead`);
		this.name = "StreamIdleTimeoutError";
		this.idleTimeoutMs = idleTimeoutMs;
	}
}

/**
 * A stream that keeps trickling events never trips the idle watchdog, yet the
 * summarization it feeds is serialized on the session's agent-event queue: a
 * slow-but-alive request holds tool results at the batch barrier and keeps typed
 * input queued until the user aborts. The wall-clock budget bounds that class.
 */
export class StreamDurationBudgetError extends Error {
	readonly maxDurationMs: number;
	constructor(maxDurationMs: number) {
		super(
			`Summarization stream exceeded its ${maxDurationMs}ms wall-clock budget; treating the request as too slow to keep the session waiting`,
		);
		this.name = "StreamDurationBudgetError";
		this.maxDurationMs = maxDurationMs;
	}
}

/** Matches the agent stream idle-timeout default (`httpIdleTimeoutMs`). */
export const DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS = 300_000;

/**
 * Total time one summarization attempt may hold the session. Well above healthy
 * summarizations (tens of seconds) and below the idle budget, so a live-but-slow
 * provider fails fast enough to keep the session interactive. Retries apply this
 * budget per attempt.
 */
export const DEFAULT_SUMMARIZATION_MAX_DURATION_MS = 120_000;

/**
 * How much the wall-clock budget grows per estimated input token.
 *
 * The 120s floor covers healthy summaries. Large sessions summarize hundreds of
 * thousands of tokens: a 257k-token input already exceeds 120s on slower
 * providers while still streaming (#1068), so the budget scales with the amount
 * being summarized. 2ms/token assumes a worst-case sustained throughput of ~500
 * tokens/second; faster providers simply finish well inside the budget.
 */
export const SUMMARIZATION_MAX_DURATION_PER_TOKEN_MS = 2;

/**
 * Absolute ceiling for one summarization attempt. The wall-clock budget exists
 * to stop a slow-but-alive stream from holding the session forever; it must stay
 * a bound, so size-scaled budgets are clamped here instead of growing linearly
 * without limit.
 */
export const SUMMARIZATION_MAX_DURATION_CAP_MS = 1_800_000;

/**
 * Total wall clock ONE compaction may hold the session across every attempt,
 * retry and overflow shrink.
 *
 * The per-attempt budget is deliberately proportional to the input, so a large
 * session legally licenses a 690s attempt (345k tokens) or the full 30-minute
 * ceiling (900k tokens), and each retry re-arms that budget from scratch: the
 * user's wait grew with the very thing that made it slow, without bound (#1741).
 * This cap is the session-health bound the per-attempt budget cannot be: it
 * never scales with the input, and every attempt of one compaction shares it.
 */
export const SUMMARIZATION_TOTAL_BUDGET_MS = 900_000;

/**
 * Total budget for one compaction. Size never raises it; only an explicit
 * `compaction.summarizationMaxDurationMs` override does, because an operator who
 * deliberately allows a longer single attempt must not have that attempt cut
 * short by the total. Clamped to {@link SUMMARIZATION_MAX_DURATION_CAP_MS}.
 */
export function summarizationTotalBudgetMs(attemptOverrideMs?: number): number {
	const override =
		attemptOverrideMs !== undefined && Number.isFinite(attemptOverrideMs) && attemptOverrideMs > 0
			? Math.min(SUMMARIZATION_MAX_DURATION_CAP_MS, attemptOverrideMs)
			: 0;
	return Math.max(SUMMARIZATION_TOTAL_BUDGET_MS, override);
}

/**
 * One compaction outlived {@link SUMMARIZATION_TOTAL_BUDGET_MS}. Distinct from
 * {@link StreamDurationBudgetError}, which bounds a single attempt: this one says
 * no further attempt may start, so recovery must come from the deterministic
 * fallback rather than another provider request.
 */
export class SummarizationTotalBudgetError extends Error {
	readonly totalBudgetMs: number;
	constructor(totalBudgetMs: number) {
		super(
			`Compaction exceeded its ${totalBudgetMs}ms total wall-clock budget across every summarization attempt and retry`,
		);
		this.name = "SummarizationTotalBudgetError";
		this.totalBudgetMs = totalBudgetMs;
	}
}

export interface SummarizationDeadline {
	readonly totalBudgetMs: number;
	/** Time left before the whole compaction is out of budget; never negative. */
	remainingMs(): number;
	/**
	 * Clamp one attempt's wall-clock budget to what the compaction has left, so a
	 * retry started near the deadline cannot re-arm a full attempt budget. Throws
	 * {@link SummarizationTotalBudgetError} once nothing is left.
	 */
	attemptBudgetMs(requestedMs: number): number;
}

export function createSummarizationDeadline(
	totalBudgetMs: number,
	now: () => number = Date.now,
): SummarizationDeadline {
	const startedMs = now();
	const remainingMs = (): number => Math.max(0, totalBudgetMs - (now() - startedMs));
	return {
		totalBudgetMs,
		remainingMs,
		attemptBudgetMs: (requestedMs: number): number => {
			const remaining = remainingMs();
			if (remaining <= 0) throw new SummarizationTotalBudgetError(totalBudgetMs);
			return Math.min(requestedMs, remaining);
		},
	};
}

/**
 * Total time one summarization attempt may hold the session, sized to its input.
 *
 * The budget never shrinks below {@link DEFAULT_SUMMARIZATION_MAX_DURATION_MS};
 * inputs small enough that `2ms/token` stays under that floor keep the exact
 * 120s contract. Above ~60k estimated tokens the budget grows by
 * {@link SUMMARIZATION_MAX_DURATION_PER_TOKEN_MS} per token and is clamped to
 * {@link SUMMARIZATION_MAX_DURATION_CAP_MS}. An explicit positive `overrideMs`
 * (e.g. the `compaction.summarizationMaxDurationMs` setting) replaces the
 * computed budget; non-finite and non-positive values are ignored.
 */
export function summarizationMaxDurationMs(estimatedInputTokens: number, overrideMs?: number): number {
	if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs > 0) {
		return Math.min(SUMMARIZATION_MAX_DURATION_CAP_MS, overrideMs);
	}
	const scaled = estimatedInputTokens * SUMMARIZATION_MAX_DURATION_PER_TOKEN_MS;
	return Math.min(SUMMARIZATION_MAX_DURATION_CAP_MS, Math.max(DEFAULT_SUMMARIZATION_MAX_DURATION_MS, scaled));
}

export interface ConsumeStreamWithIdleTimeoutOptions<T, R = void> {
	/** Silence budget per read; the timer resets on every event. */
	readonly idleTimeoutMs: number;
	/** Total wall-clock budget for the whole stream; omit to leave it unbounded. */
	readonly maxDurationMs?: number;
	/** Tear down the underlying request (abort the request-local controller). */
	readonly abort: () => void;
	readonly onEvent?: (event: T) => void;
	/** Caller cancellation; an abort here ends the wait without an idle error. */
	readonly signal?: AbortSignal;
	/**
	 * Final settlement of the stream (its `result()`), awaited under the SAME
	 * timers as iteration. A provider whose iterator ends without pushing a
	 * terminal `done`/`error` event leaves `result()` pending forever; settling it
	 * after the watchdog's timers were cleared parked compaction with no timer
	 * armed at all (#1741).
	 */
	readonly settle?: () => Promise<R>;
}

const IDLE_TRIP = "idle-trip" as const;
const BUDGET_TRIP = "budget-trip" as const;
const CALLER_ABORTED = "caller-aborted" as const;
type Trip = typeof IDLE_TRIP | typeof BUDGET_TRIP | typeof CALLER_ABORTED;
type Watched<V> = { readonly kind: "value"; readonly value: V } | { readonly kind: "trip"; readonly trip: Trip };

/**
 * Drain an event stream, failing with {@link StreamIdleTimeoutError} when no
 * event arrives within `idleTimeoutMs`. Caller aborts propagate as the
 * stream's own abort outcome, never masked as an idle timeout.
 */
export function consumeStreamWithIdleTimeout<T>(
	stream: AsyncIterable<T> | PromiseLike<AsyncIterable<T>>,
	options: ConsumeStreamWithIdleTimeoutOptions<T, void> & { settle?: undefined },
): Promise<void>;
export function consumeStreamWithIdleTimeout<T, R>(
	stream: AsyncIterable<T> | PromiseLike<AsyncIterable<T>>,
	options: ConsumeStreamWithIdleTimeoutOptions<T, R> & { settle: () => Promise<R> },
): Promise<R>;
export async function consumeStreamWithIdleTimeout<T, R>(
	stream: AsyncIterable<T> | PromiseLike<AsyncIterable<T>>,
	options: ConsumeStreamWithIdleTimeoutOptions<T, R>,
): Promise<R | undefined> {
	const { idleTimeoutMs, maxDurationMs, abort, onEvent, signal, settle } = options;
	let iterator: AsyncIterator<T> | undefined;
	// The caller signal and the one absolute budget outlive every read, so they only wake the wait in
	// progress. Racing each read against a promise that lives as long as the stream left a reaction
	// holding that read's result until the stream ended (senpi#8522).
	let wake: ((trip: Trip) => void) | undefined;
	let budgetTripped = false;
	let budgetTimer: ReturnType<typeof setTimeout> | undefined;
	const budgetMs = maxDurationMs ?? 0;
	if (maxDurationMs !== undefined) {
		budgetTimer = setTimeout(() => {
			budgetTripped = true;
			wake?.(BUDGET_TRIP);
		}, budgetMs);
		budgetTimer.unref?.();
	}
	/**
	 * Waits for `work` under the budget, a fresh idle window when `idle`, and the caller signal when
	 * `caller`. A trip that already fired loses to work that already settled, as in a race.
	 */
	const watch = async <V>(work: PromiseLike<V>, idle: boolean, caller: boolean): Promise<Watched<V>> => {
		const { promise, resolve, reject } = Promise.withResolvers<Watched<V>>();
		const trip = (reason: Trip) => resolve({ kind: "trip", trip: reason });
		const onAbort = () => trip(CALLER_ABORTED);
		const timer = idle ? setTimeout(() => trip(IDLE_TRIP), idleTimeoutMs) : undefined;
		timer?.unref?.();
		Promise.resolve(work).then((value) => resolve({ kind: "value", value }), reject);
		if (caller && signal?.aborted) void Promise.resolve().then(onAbort);
		else if (caller) signal?.addEventListener("abort", onAbort, { once: true });
		if (budgetTripped) void Promise.resolve().then(() => trip(BUDGET_TRIP));
		wake = trip;
		try {
			return await promise;
		} finally {
			wake = undefined;
			clearTimeout(timer);
			if (caller) signal?.removeEventListener("abort", onAbort);
		}
	};
	const tripError = (trip: typeof IDLE_TRIP | typeof BUDGET_TRIP): Error =>
		trip === IDLE_TRIP ? new StreamIdleTimeoutError(idleTimeoutMs) : new StreamDurationBudgetError(budgetMs);
	// Settle the stream under the timers this call already armed. Every exit that
	// is not a thrown watchdog error goes through here, so `result()` can never be
	// awaited with no deadline in force.
	const settleUnderWatchdogs = async (): Promise<R | undefined> => {
		if (!settle) return undefined;
		const outcome = await watch(settle(), true, false);
		if (outcome.kind === "value") return outcome.value;
		abort();
		throw tripError(outcome.trip === IDLE_TRIP ? IDLE_TRIP : BUDGET_TRIP);
	};
	try {
		// A caller that already cancelled still settles its stream - the terminal
		// aborted message is what callers return - but under the same watchdogs.
		if (signal?.aborted) return await settleUnderWatchdogs();
		const caller = signal !== undefined;
		let resolvedStream: AsyncIterable<T>;
		if (Symbol.asyncIterator in stream) {
			resolvedStream = stream;
		} else {
			const acquired = await watch(stream, false, caller);
			if (acquired.kind === "trip") {
				if (acquired.trip === CALLER_ABORTED) return await settleUnderWatchdogs();
				abort();
				throw tripError(BUDGET_TRIP);
			}
			resolvedStream = acquired.value;
		}
		iterator = resolvedStream[Symbol.asyncIterator]();

		while (true) {
			const read = await watch(iterator.next(), true, caller);
			if (read.kind === "trip") {
				if (read.trip === CALLER_ABORTED) {
					void iterator.return?.();
					return await settleUnderWatchdogs();
				}
				abort();
				void iterator.return?.();
				throw tripError(read.trip);
			}
			if (read.value.done) return await settleUnderWatchdogs();
			onEvent?.(read.value.value);
		}
	} finally {
		if (budgetTimer !== undefined) clearTimeout(budgetTimer);
	}
}
