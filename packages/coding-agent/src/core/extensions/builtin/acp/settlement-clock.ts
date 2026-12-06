export interface AcpClock {
	readonly now: () => number;
	/** Schedule a wakeup and return its cancellation function. */
	readonly wake: (callback: () => void, delayMs: number) => () => void;
}

export const acpClock: AcpClock = {
	now: () => performance.now(),
	wake(callback, delayMs) {
		const timer = setTimeout(callback, delayMs);
		return () => clearTimeout(timer);
	},
};

export function atAcpCutoff(clock: AcpClock, cutoff: number, callback: () => void): () => void {
	let cancel: (() => void) | undefined;
	let closed = false;
	const wake = (): void => {
		if (closed) return;
		const left = cutoff - clock.now();
		if (left > 0) cancel = clock.wake(wake, Math.ceil(left));
		else {
			closed = true;
			callback();
		}
	};
	wake();
	return () => {
		closed = true;
		cancel?.();
	};
}
