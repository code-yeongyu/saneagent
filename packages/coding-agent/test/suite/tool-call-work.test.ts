import { afterEach, expect, it, vi } from "vitest";
import { ToolCallWork } from "../../src/core/extensions/tool-call-work.ts";

afterEach(() => {
	vi.useRealTimers();
});

it("waits for tracked work, including work started while it waits, and never reports a timeout", async () => {
	const work = new ToolCallWork();
	const first = Promise.withResolvers<void>();
	const second = Promise.withResolvers<void>();
	const onTimeout = vi.fn();
	work.track(first.promise);
	let done = false;
	const settled = work.settled(1_000, onTimeout).then(() => {
		done = true;
	});
	work.track(second.promise);
	first.resolve();
	await Promise.resolve();
	expect(done).toBe(false);
	second.reject(new Error("handler failed"));
	await settled;
	expect(work.pending).toBe(0);
	expect(onTimeout).not.toHaveBeenCalled();
});

it("stops waiting at the deadline and reports how much work is still running (senpi#5470)", async () => {
	vi.useFakeTimers();
	const work = new ToolCallWork();
	const onTimeout = vi.fn();
	work.track(new Promise<void>(() => {}));
	let done = false;
	const settled = work.settled(10_000, onTimeout).then(() => {
		done = true;
	});

	// When: the clock reaches just short of the deadline, then the deadline itself.
	await vi.advanceTimersByTimeAsync(9_999);
	expect(done).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	await settled;

	// Then: the wait ended and the timeout was reported once, with the work that still runs.
	expect(onTimeout).toHaveBeenCalledExactlyOnceWith(1);
	expect(work.pending).toBe(1);
	expect(vi.getTimerCount()).toBe(0);
});

it("returns a value that is not a promise untouched and does not track it", () => {
	const work = new ToolCallWork();
	expect(work.track(7)).toBe(7);
	expect(work.pending).toBe(0);
});
