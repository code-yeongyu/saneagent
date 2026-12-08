import { USAGE_TIMEOUT_MS, type UsageProvider } from "../../core/subscription-limits/usage-endpoints.ts";
import type { UsageRefreshOutcome } from "../../core/subscription-limits/usage-poller.ts";
import type { SessionWorkerToHost } from "./session-worker-protocol.ts";

/**
 * The isolate side of a forced usage re-read (senpi#3803). The poller runs on the host and feeds the host's store, so
 * a refresh asked for inside an isolate goes to the host and waits for its answer. The host answers once its pass has
 * reported, and the store's mirror frames for that pass travel ahead of the answer on the same port (senpi#3695), so
 * the isolate's store already holds the new reading when the request resolves. A host that never answers (it went
 * away mid-request) ends the request as `timed_out` after the usage read budget its own pass works under, so
 * `/gpt-account try` and a turn's re-read cannot hang on it (senpi#8341).
 */
export class WorkerUsageRefresh {
	readonly #send: (message: SessionWorkerToHost) => void;
	readonly #pending = new Map<number, (outcome: UsageRefreshOutcome) => void>();
	#next = 0;

	constructor(send: (message: SessionWorkerToHost) => void) {
		this.#send = send;
	}

	readonly request = (provider: UsageProvider): Promise<UsageRefreshOutcome> =>
		new Promise((resolve) => {
			const id = this.#next++;
			const deadline = setTimeout(() => this.settle(id, "timed_out"), USAGE_TIMEOUT_MS);
			this.#pending.set(id, (outcome) => {
				clearTimeout(deadline);
				resolve(outcome);
			});
			this.#send({ type: "usage_refresh", id, provider });
		});

	settle(id: number, outcome: UsageRefreshOutcome): void {
		const resolve = this.#pending.get(id);
		this.#pending.delete(id);
		resolve?.(outcome);
	}
}
