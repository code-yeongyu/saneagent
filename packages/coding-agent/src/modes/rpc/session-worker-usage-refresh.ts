import type { MessagePort } from "node:worker_threads";
import type { UsageProvider } from "../../core/subscription-limits/usage-endpoints.ts";
import type { UsageRefreshOutcome } from "../../core/subscription-limits/usage-poller.ts";
import type { SessionWorkerToHost } from "./session-worker-protocol.ts";

type PendingRefresh = {
	readonly resolve: (outcome: UsageRefreshOutcome) => void;
	readonly timer: ReturnType<typeof setTimeout>;
};

/**
 * The isolate side of a forced usage re-read (senpi#3803). The host's mirror frames travel ahead of its answer on
 * the same port, so the isolate has the new reading when the request resolves. An unanswered request fails after
 * 30 seconds; losing the host fails it immediately instead of leaving the command waiting forever (senpi#8341).
 */
export class WorkerUsageRefresh {
	readonly #port: MessagePort;
	readonly #pending = new Map<number, PendingRefresh>();
	#next = 0;
	#closed = false;

	constructor(port: MessagePort) {
		this.#port = port;
		port.once("close", () => this.close());
	}

	readonly request = (provider: UsageProvider): Promise<UsageRefreshOutcome> => {
		if (this.#closed) return Promise.resolve("host_disconnected");
		return new Promise((resolve) => {
			const id = this.#next++;
			const timer = setTimeout(() => this.settle(id, "timed_out"), 30_000);
			this.#pending.set(id, { resolve, timer });
			const message: SessionWorkerToHost = { type: "usage_refresh", id, provider };
			this.#port.postMessage(message);
		});
	};

	settle(id: number, outcome: UsageRefreshOutcome): void {
		const pending = this.#pending.get(id);
		if (pending === undefined) return;
		this.#pending.delete(id);
		clearTimeout(pending.timer);
		pending.resolve(outcome);
	}

	close(): void {
		this.#closed = true;
		for (const id of this.#pending.keys()) this.settle(id, "host_disconnected");
	}
}
