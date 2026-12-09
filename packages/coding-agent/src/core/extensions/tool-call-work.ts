/** How long a run's terminal record waits on that work before it is written anyway, with a warning. */
export const TOOL_CALL_WORK_SETTLE_MS = 10_000;

/**
 * Extension work started inside a tool call (senpi#5470): every tool hook and tool event handler the engine calls for
 * one. Most of it settles while the engine waits; a handler the host stopped waiting on (an abort, a deadline, a
 * budget) keeps running, and what it writes still belongs to the run. The run's terminal lifecycle record waits for
 * that work, bounded, so the order follows the work and not the timing of the handler.
 */
export class ToolCallWork {
	private readonly running = new Set<Promise<void>>();

	/** Records `work` while it runs and returns it unchanged, so a caller's own await keeps its timing. */
	track<T>(work: T): T {
		if (!(work instanceof Promise)) return work;
		const forget = (): void => {
			this.running.delete(settled);
		};
		const settled: Promise<void> = work.then(forget, forget);
		this.running.add(settled);
		return work;
	}

	get pending(): number {
		return this.running.size;
	}

	/**
	 * Resolves once every tracked piece of work settled, including work started while waiting, or when `timeoutMs`
	 * passes: then `onTimeout` hears how many are still running, and the caller writes its record without them.
	 */
	async settled(timeoutMs: number, onTimeout: (pending: number) => void): Promise<void> {
		if (this.running.size === 0) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<"expired">((resolve) => {
			timer = setTimeout(() => resolve("expired"), timeoutMs);
		});
		try {
			while (this.running.size > 0) {
				if ((await Promise.race([Promise.all(this.running), expired])) === "expired") {
					onTimeout(this.running.size);
					return;
				}
			}
		} finally {
			clearTimeout(timer);
		}
	}
}
