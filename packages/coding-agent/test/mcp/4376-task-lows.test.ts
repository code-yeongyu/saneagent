import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupMrtrLifecycle, fixture } from "./fixtures/mrtr-lifecycle.ts";

afterEach(cleanupMrtrLifecycle);

const task = (status = "working", fields: Record<string, unknown> = {}) => ({
	resultType: "complete",
	taskId: "task-4376",
	status,
	createdAt: "2026-07-28T00:00:00Z",
	lastUpdatedAt: "2026-07-28T00:00:00Z",
	ttlMs: null,
	pollIntervalMs: 400_000,
	...fields,
});
const final = { content: [{ type: "text", text: "task output" }] };

describe("senpi#4376 task lifetime follow-ups", () => {
	it("a server interval of 0 is polled no faster than the client floor", async () => {
		const f = await fixture(
			[task("working", { resultType: "task", pollIntervalMs: 0 }), task("completed", { result: final })],
			true,
		);
		const firstPoll = f.clock.nextScheduled(250);
		const pending = f.client.callTool({ name: "test" });
		await firstPoll;
		expect(f.transport.calls).toHaveLength(1);
		f.clock.advance(250);
		expect(await pending).toMatchObject(final);
		expect(f.transport.calls[1]).toMatchObject({ method: "tasks/get" });
		expect(f.clock.timers.size).toBe(0);
	});

	it("Esc settles the call at once, without waiting for the server to answer tasks/cancel", async () => {
		const f = await fixture([task("working", { resultType: "task" }), undefined], true);
		const caller = new AbortController();
		const working = Promise.withResolvers<void>();
		let settled = false;
		const pending = f.client
			.callTool({ name: "test" }, undefined, { signal: caller.signal, onprogress: () => working.resolve() })
			.finally(() => {
				settled = true;
			});
		const rejected = expect(pending).rejects.toMatchObject({ code: "MCP_MRTR_CANCELLED" });
		await working.promise;
		caller.abort();
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toBe(true);
		await rejected;
		expect(f.transport.calls.at(-1)).toMatchObject({ method: "tasks/cancel", params: { taskId: "task-4376" } });
	});
});
