// senpi#7427: a pending `host handoff --when idle` held all new work back until the host's next idle point, with no
// limit, so a host whose sessions kept working refused every prompt forever. Since omo#10091 nothing waits for an idle
// point and nothing is refused: the successor starts at once and the busy sessions finish on the predecessor. The
// limit now bounds that predecessor instead: work still running on it when the limit passes ends with it, so a turn
// that never stops cannot keep two generations alive forever. A blocked handover hands nothing over and ends nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type HandoverOutcome,
	HostIdleHandover,
	IDLE_HANDOVER_LIMIT_MS_ENV,
	IDLE_HANDOVER_WAIT_LIMIT_MS,
	type IdleHandoverRequest,
	idleHandoverLimitMs,
} from "../../../src/modes/rpc/host-idle-handover.ts";

const REQUEST: IdleHandoverRequest = {
	operationId: "op-7427",
	ifInstanceId: "instance-7427",
	ifGeneration: 0,
	targetRuntimeBuildId: "sha256:new",
	launch: { command: "senpi", args: [] },
	hostArgs: [],
	env: {},
};

const COMPLETED: HandoverOutcome = {
	ok: true,
	successor: { pid: 2, instanceId: "instance-next", generation: 1, runtimeBuildId: "sha256:new" },
};

function busyHost(outcome: HandoverOutcome): { readonly handover: HostIdleHandover; readonly ended: () => number } {
	let ended = 0;
	const handover = new HostIdleHandover({
		identity: () => ({ instanceId: "instance-7427", generation: 0, runtimeBuildId: "sha256:old" }),
		perform: async () => outcome,
		onDrainLimit: () => {
			ended++;
		},
	});
	return { handover, ended: () => ended };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("senpi#7427: a handed-over host is bounded", () => {
	it("#given a completed handover whose host still runs work #when the limit passes #then the host is ended once", async () => {
		const { handover, ended } = busyHost(COMPLETED);
		expect(await handover.begin(REQUEST)).toMatchObject({ view: { state: "handover_completed" } });

		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS - 1);
		expect(ended()).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(ended()).toBe(1);
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS);
		expect(ended()).toBe(1);
	});

	it("#given a host that exits before the limit #when it is disposed #then the limit never ends it", async () => {
		const { handover, ended } = busyHost(COMPLETED);
		await handover.begin(REQUEST);
		handover.dispose();
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS);
		expect(ended()).toBe(0);
	});

	it("#given a blocked handover #when the limit passes #then nothing is ended and another operation may begin", async () => {
		const { handover, ended } = busyHost({ ok: false, reason: "successor_unavailable: exited" });
		expect(await handover.begin(REQUEST)).toMatchObject({ view: { state: "handover_blocked" } });
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS);
		expect(ended()).toBe(0);
		expect(await handover.begin({ ...REQUEST, operationId: "op-7427-again" })).toMatchObject({
			view: { operationId: "op-7427-again", state: "handover_blocked" },
		});
		handover.dispose();
	});

	it("reads the operator's limit from the environment and falls back to the default", () => {
		expect(idleHandoverLimitMs({ [IDLE_HANDOVER_LIMIT_MS_ENV]: "1500" })).toBe(1500);
		expect(idleHandoverLimitMs({ [IDLE_HANDOVER_LIMIT_MS_ENV]: "soon" })).toBe(IDLE_HANDOVER_WAIT_LIMIT_MS);
		expect(idleHandoverLimitMs({})).toBe(IDLE_HANDOVER_WAIT_LIMIT_MS);
	});
});
