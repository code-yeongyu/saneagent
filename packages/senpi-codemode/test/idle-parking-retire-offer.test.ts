import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdleParkingKernel, parkWhenIdle } from "../src/extension/idle-parking-kernel.ts";
import type { EvalKernel, EvalKernelResult, EvalKernelRunInput } from "../src/tool/types.ts";

/** A kernel that can tell whether anything is alive in it; each offer waits until the test answers it. */
interface OfferingKernel extends EvalKernel {
	readonly id: number;
	readonly ran: string[];
	readonly offers: Array<(retired: boolean) => void>;
	closed: boolean;
	running: string | null;
	queued: string[];
	retireIfIdle?: () => Promise<boolean>;
}

function offeringKernel(id: number): OfferingKernel {
	const kernel: OfferingKernel = {
		id,
		ran: [],
		offers: [],
		closed: false,
		running: null,
		queued: [],
		run: async (input: EvalKernelRunInput): Promise<EvalKernelResult> => {
			if (kernel.closed) throw new Error(`kernel ${id} is closed`);
			kernel.ran.push(input.cellId);
			return { type: "result", cellId: input.cellId, ok: true, valueRepr: `kernel ${id}`, durationMs: 1 };
		},
		cancelQueued: () => false,
		interrupt: async () => ({ stateRetained: Promise.resolve(true) }),
		queueSnapshot: () => ({ activeCellId: kernel.running, queuedCellIds: kernel.queued }),
		deliverToolReply: () => {},
		reset: async () => {},
		close: async () => {
			kernel.closed = true;
		},
		retireIfIdle: vi.fn(
			() =>
				new Promise<boolean>((resolve) => {
					kernel.offers.push((retired) => {
						// An accepted offer leaves the kernel closed, as the contract says.
						if (retired) kernel.closed = true;
						resolve(retired);
					});
				}),
		),
	};
	return kernel;
}

function answer(kernel: OfferingKernel, retired: boolean): void {
	const offer = kernel.offers.shift();
	if (offer === undefined) throw new Error(`kernel ${kernel.id} has no open offer`);
	offer(retired);
}

function silentKernel(id: number): OfferingKernel {
	const kernel = offeringKernel(id);
	delete kernel.retireIfIdle;
	return kernel;
}

const MINUTE = 60_000;

describe("IdleParkingKernel retire offers", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("Given an idle kernel that declines the offer when the next cell runs then it runs on the same kernel with no notice, and the window starts over", async () => {
		const first = offeringKernel(1);
		const restart = vi.fn(async () => offeringKernel(2));
		const onParked = vi.fn();
		const parked = new IdleParkingKernel("js", 1, first, restart, onParked);

		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(first.retireIfIdle).toHaveBeenCalledTimes(1);
		answer(first, false);
		await vi.advanceTimersByTimeAsync(0);

		const result = await parked.run({ cellId: "after-offer", code: "x" });
		expect(first.ran).toEqual(["after-offer"]);
		expect(result.kernelState).toBeUndefined();
		expect(result.notice).toBeUndefined();
		expect(restart).not.toHaveBeenCalled();
		expect(onParked).not.toHaveBeenCalled();
		expect(first.closed).toBe(false);

		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(first.retireIfIdle).toHaveBeenCalledTimes(2);
		answer(first, false);
		await parked.close();
	});

	it("Given an idle kernel that accepts the offer when the next cell runs then it runs on a fresh kernel whose result says it was restarted", async () => {
		const first = offeringKernel(1);
		const second = offeringKernel(2);
		const restart = vi.fn(async () => second);
		const onParked = vi.fn();
		const parked = new IdleParkingKernel("js", 1, first, restart, onParked);

		await vi.advanceTimersByTimeAsync(MINUTE);
		answer(first, true);
		await vi.advanceTimersByTimeAsync(0);
		expect(onParked).toHaveBeenCalledTimes(1);
		expect(restart).not.toHaveBeenCalled();

		const result = await parked.run({ cellId: "after-retire", code: "x" });
		expect(restart).toHaveBeenCalledTimes(1);
		expect(second.ran).toEqual(["after-retire"]);
		expect(result.kernelState).toBe("restarted");
		const next = await parked.run({ cellId: "later", code: "y" });
		expect(next.kernelState).toBeUndefined();
		await parked.close();
	});

	it("Given a cell submitted while an offer is open when the kernel declines then the cell runs once, on that kernel", async () => {
		const first = offeringKernel(1);
		const restart = vi.fn(async () => offeringKernel(2));
		const parked = new IdleParkingKernel("js", 1, first, restart);

		await vi.advanceTimersByTimeAsync(MINUTE);
		const submitted = parked.run({ cellId: "during-offer", code: "x" });
		await vi.advanceTimersByTimeAsync(0);
		expect(first.ran).toEqual([]);
		expect(parked.queueSnapshot().queuedCellIds).toEqual(["during-offer"]);

		answer(first, false);
		const result = await submitted;
		expect(first.ran).toEqual(["during-offer"]);
		expect(result.kernelState).toBeUndefined();
		expect(restart).not.toHaveBeenCalled();
		await parked.close();
	});

	it("Given a cell submitted while an offer is open when the kernel accepts then the cell runs once, on the fresh kernel", async () => {
		const first = offeringKernel(1);
		const second = offeringKernel(2);
		const parked = new IdleParkingKernel("js", 1, first, async () => second);

		await vi.advanceTimersByTimeAsync(MINUTE);
		const submitted = parked.run({ cellId: "during-offer", code: "x" });
		await vi.advanceTimersByTimeAsync(0);
		answer(first, true);
		const result = await submitted;

		expect(first.ran).toEqual([]);
		expect(second.ran).toEqual(["during-offer"]);
		expect(result.kernelState).toBe("restarted");
		await parked.close();
	});

	it("Given a running cell, a queued cell or kernel tools when the window elapses then no offer is made", async () => {
		const first = offeringKernel(1);
		const parked = new IdleParkingKernel("js", 1, first, async () => offeringKernel(2));

		first.running = "detached";
		await vi.advanceTimersByTimeAsync(MINUTE);
		first.running = null;
		first.queued = ["waiting"];
		await vi.advanceTimersByTimeAsync(MINUTE);
		first.queued = [];
		first.listKernelToolNames = () => ["add"];
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(first.retireIfIdle).not.toHaveBeenCalled();

		first.listKernelToolNames = () => [];
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(first.retireIfIdle).toHaveBeenCalledTimes(1);
		answer(first, false);
		await parked.close();
	});

	it("Given no idle-park setting when a kernel that can tell is wrapped then it is offered retirement after the default window and never closed blindly", async () => {
		const kernel = offeringKernel(1);
		const wrapped = parkWhenIdle("js", undefined, kernel, async () => offeringKernel(2));

		expect(wrapped).not.toBe(kernel);
		await vi.advanceTimersByTimeAsync(30 * MINUTE - 1);
		expect(kernel.retireIfIdle).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(kernel.retireIfIdle).toHaveBeenCalledTimes(1);
		answer(kernel, false);
		await vi.advanceTimersByTimeAsync(0);
		expect(kernel.closed).toBe(false);
		await wrapped.close();
	});

	it("Given no idle-park setting when a kernel that cannot tell is wrapped then the same kernel comes back and no timer is armed", () => {
		const kernel = silentKernel(1);

		expect(parkWhenIdle("py", undefined, kernel, async () => offeringKernel(2))).toBe(kernel);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("Given an explicit zero when a kernel that can tell is wrapped then the same kernel comes back and no timer is armed", () => {
		const kernel = offeringKernel(1);

		expect(parkWhenIdle("js", 0, kernel, async () => offeringKernel(2))).toBe(kernel);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("Given an explicit window when a kernel that cannot tell idles through it then it is closed and the next cell restarts it", async () => {
		const kernel = silentKernel(1);
		const second = offeringKernel(2);
		const wrapped = parkWhenIdle("py", 2, kernel, async () => second);

		expect(wrapped).not.toBe(kernel);
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		expect(kernel.closed).toBe(true);
		const result = await wrapped.run({ cellId: "after-park", code: "x" });
		expect(second.ran).toEqual(["after-park"]);
		expect(result.kernelState).toBe("restarted");
		await wrapped.close();
	});
});
