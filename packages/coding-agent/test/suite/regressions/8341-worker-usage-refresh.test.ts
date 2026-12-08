import { once } from "node:events";
import { MessageChannel } from "node:worker_threads";
import { afterEach, expect, test, vi } from "vitest";
import { WorkerUsageRefresh } from "../../../src/modes/rpc/session-worker-usage-refresh.ts";

// senpi#8341: the worker-host request must finish even when its answer never arrives.
// Real ports cover host loss; only the deadline clock is fake. No poller or provider is mocked.
afterEach(() => vi.useRealTimers());

test("an unanswered refresh times out once, ignores a late answer, and allows a later refresh", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const { port1, port2 } = new MessageChannel();
	try {
		const refresh = new WorkerUsageRefresh(port1);
		let finished = false;
		const first = refresh.request("chatgpt-subscription").then((outcome) => {
			finished = true;
			return outcome;
		});
		await vi.advanceTimersByTimeAsync(29_999);
		expect(finished).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(finished).toBe(true);
		expect(await first).toBe("timed_out");
		refresh.settle(0, "refreshed");

		const next = refresh.request("chatgpt-subscription");
		refresh.settle(1, "refreshed");
		expect(await next).toBe("refreshed");
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		port1.close();
		port2.close();
	}
});

test("a host disappearing mid-request fails pending and future refreshes without waiting for the deadline", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const { port1, port2 } = new MessageChannel();
	try {
		const refresh = new WorkerUsageRefresh(port1);
		const received = once(port2, "message");
		const outcomes: string[] = [];
		const first = refresh.request("chatgpt-subscription").then((outcome) => outcomes.push(outcome));
		const second = refresh.request("anthropic-subscription").then((outcome) => outcomes.push(outcome));
		await received;
		const disconnected = once(port1, "close");
		port2.close();
		await disconnected;

		expect(outcomes).toEqual(["host_disconnected", "host_disconnected"]);
		await Promise.all([first, second]);
		expect(await refresh.request("chatgpt-subscription")).toBe("host_disconnected");
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		port1.close();
		port2.close();
	}
});
