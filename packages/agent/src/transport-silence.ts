/**
 * Transport-silence bound for one provider request (senpi#4608).
 *
 * Routes that keep a thinking request alive (Anthropic `ping` events, OpenAI SSE comments, Codex SSE) do not go a
 * minute without bytes, so a request that receives none for the bound is dead and ends with a retryable stall. Every
 * route, enforced or not, reports a visible wait once bytes have stopped for {@link TRANSPORT_SILENCE_NOTICE_MS}, and
 * clears it with the next byte or the end of the request.
 */

export const TRANSPORT_SILENCE_NOTICE_MS = 15_000;

// The wording keeps "timed out" so the retryable-error classifier treats it like the other stream bounds.
export class StreamTransportSilentError extends Error {
	constructor(timeoutMs: number) {
		super(
			`Provider transport went silent and timed out after ${timeoutMs}ms (raise transportSilenceTimeoutMs: retry.provider.transportSilenceTimeoutMs in senpi settings; 0 disables)`,
		);
		this.name = "StreamTransportSilentError";
	}
}

/** `silentSince` is when the last byte arrived while the wait is shown, and `undefined` once it clears. */
export interface TransportSilenceStatus {
	readonly silentSince: number | undefined;
}

export interface TransportSilenceWatch {
	activity(): void;
	dispose(): void;
}

export function watchTransportSilence(options: {
	readonly timeoutMs: number | undefined;
	readonly onExpire: (error: StreamTransportSilentError) => void;
	readonly onStatus: ((status: TransportSilenceStatus) => void) | undefined;
}): TransportSilenceWatch {
	const { timeoutMs, onExpire, onStatus } = options;
	let lastActivityAt = Date.now();
	let waitShown = false;
	let disposed = false;
	let noticeTimer: ReturnType<typeof setTimeout> | undefined;
	let expiryTimer: ReturnType<typeof setTimeout> | undefined;

	// Timers are re-armed lazily when they fire, so a stream of bytes costs no timer churn.
	const armNotice = (delayMs: number): void => {
		noticeTimer = setTimeout(() => {
			const silentMs = Date.now() - lastActivityAt;
			if (silentMs < TRANSPORT_SILENCE_NOTICE_MS) return armNotice(TRANSPORT_SILENCE_NOTICE_MS - silentMs);
			noticeTimer = undefined;
			waitShown = true;
			onStatus?.({ silentSince: lastActivityAt });
		}, delayMs);
	};
	const armExpiry = (bound: number, delayMs: number): void => {
		expiryTimer = setTimeout(() => {
			const silentMs = Date.now() - lastActivityAt;
			if (silentMs < bound) return armExpiry(bound, bound - silentMs);
			expiryTimer = undefined;
			onExpire(new StreamTransportSilentError(bound));
		}, delayMs);
	};

	if (onStatus) armNotice(TRANSPORT_SILENCE_NOTICE_MS);
	if (timeoutMs !== undefined) armExpiry(timeoutMs, timeoutMs);

	return {
		activity: () => {
			if (disposed) return;
			lastActivityAt = Date.now();
			if (!waitShown) return;
			waitShown = false;
			onStatus?.({ silentSince: undefined });
			armNotice(TRANSPORT_SILENCE_NOTICE_MS);
		},
		dispose: () => {
			if (disposed) return;
			disposed = true;
			clearTimeout(noticeTimer);
			clearTimeout(expiryTimer);
			if (waitShown) onStatus?.({ silentSince: undefined });
		},
	};
}
