// senpi#7427: a pending `host handoff --when idle` held all new work back until the host's next idle point, with no
// limit. Since omo#10091 the successor starts at once and busy sessions finish on the predecessor; the limit now bounds
// what the predecessor TAKES, never what it runs: past it, new turns are refused there, running turns and machine work go
// on, and only a predecessor with nothing running is ended. The limit itself is clamped so no value becomes a 1 ms timer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DRAIN_STUCK_CHECK_MS,
	IDLE_HANDOVER_LIMIT_MAX_MS,
	IDLE_HANDOVER_LIMIT_MS_ENV,
	IDLE_HANDOVER_WAIT_LIMIT_MS,
	idleHandoverLimitMs,
} from "../../../src/modes/rpc/host-handover-drain-limit.ts";
import {
	type HandoverOutcome,
	HostIdleHandover,
	type IdleHandoverRequest,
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

function handedOver(
	outcome: HandoverOutcome | Promise<HandoverOutcome>,
	liveWork: () => boolean,
	onLimit: (handover: HostIdleHandover) => void = () => {},
) {
	const limits: number[] = [];
	let stuck = 0;
	let released = 0;
	const handover: HostIdleHandover = new HostIdleHandover({
		identity: () => ({ instanceId: "instance-7427", generation: 0, runtimeBuildId: "sha256:old" }),
		perform: () => Promise.resolve(outcome),
		releaseNewWork: () => {
			released++;
		},
		liveWork,
		onDrainLimit: (limitMs) => {
			limits.push(limitMs);
			onLimit(handover);
		},
		onStuck: () => {
			stuck++;
		},
	});
	return { handover, limits, stuck: () => stuck, released: () => released };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("senpi#7427: a handed-over host is bounded without ending live work", () => {
	it("#given a completed handover #when the limit passes #then new turns are refused and abort and reads still pass", async () => {
		const { handover, limits } = handedOver(COMPLETED, () => true);
		expect(await handover.begin(REQUEST)).toMatchObject({
			view: { state: "handover_completed", drainLimitMs: IDLE_HANDOVER_WAIT_LIMIT_MS },
		});
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS - 1);
		expect(handover.limitDecision({ type: "prompt" })).toBe("admit");
		expect(limits).toEqual([]);

		await vi.advanceTimersByTimeAsync(1);
		expect(limits).toEqual([IDLE_HANDOVER_WAIT_LIMIT_MS]);
		for (const type of ["bash", "compact", "resume_session", "resume_for_run", "reload"])
			expect(handover.limitDecision({ type })).toBe("refuse");
		for (const type of ["prompt", "steer", "follow_up", "wake", "send_custom_message", "admit_external_message"])
			expect(handover.limitDecision({ type })).toBe("running_session");
		for (const type of ["abort", "get_state", "get_messages", "list_sessions"])
			expect(handover.limitDecision({ type })).toBe("admit");
		handover.dispose();
	});

	it("#given a running turn or machine work past the limit #when checks keep finding it #then the host is never ended", async () => {
		const { handover, stuck } = handedOver(COMPLETED, () => true);
		await handover.begin(REQUEST);
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS + 100 * DRAIN_STUCK_CHECK_MS);
		expect(stuck()).toBe(0);
		handover.dispose();
	});

	it("#given a live-work check that throws #when the host is past its limit #then it is kept", async () => {
		const { handover, stuck } = handedOver(COMPLETED, () => {
			throw new Error("unreadable");
		});
		await handover.begin(REQUEST);
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS + 10 * DRAIN_STUCK_CHECK_MS);
		expect(stuck()).toBe(0);
		handover.dispose();
	});

	it("#given a host past its limit with nothing running #when two checks in a row find nothing #then it is ended once", async () => {
		let running = true;
		const { handover, stuck } = handedOver(COMPLETED, () => running);
		await handover.begin(REQUEST);
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS + DRAIN_STUCK_CHECK_MS);
		running = false;
		await vi.advanceTimersByTimeAsync(DRAIN_STUCK_CHECK_MS);
		expect(stuck()).toBe(0);
		await vi.advanceTimersByTimeAsync(DRAIN_STUCK_CHECK_MS);
		expect(stuck()).toBe(1);
		await vi.advanceTimersByTimeAsync(10 * DRAIN_STUCK_CHECK_MS);
		expect(stuck()).toBe(1);
	});

	it("#given a blocked handover #when the limit passes #then nothing closes and another operation may begin", async () => {
		const { handover, limits, stuck } = handedOver(
			{ ok: false, reason: "successor_unavailable: exited" },
			() => false,
		);
		expect(await handover.begin(REQUEST)).toMatchObject({ view: { state: "handover_blocked" } });
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS + 10 * DRAIN_STUCK_CHECK_MS);
		expect(limits).toEqual([]);
		expect(stuck()).toBe(0);
		expect(handover.limitDecision({ type: "prompt" })).toBe("admit");
		expect(await handover.begin({ ...REQUEST, operationId: "op-7427-again" })).toMatchObject({
			view: { operationId: "op-7427-again", state: "handover_blocked" },
		});
		handover.dispose();
	});

	// Review of #8173: a host disposed (shut down) while its successor was still starting must arm nothing afterwards.
	it.each([
		["completed", COMPLETED],
		["blocked", { ok: false, reason: "successor_unavailable: exited" } as const],
	])(
		"#given a host disposed while the switch runs #when the %s outcome lands #then no limit, cap or release follows",
		async (_label, outcome) => {
			const performed = Promise.withResolvers<HandoverOutcome>();
			const { handover, limits, stuck, released } = handedOver(performed.promise, () => false);
			const begun = handover.begin(REQUEST);
			handover.dispose();
			performed.resolve(outcome);
			await begun;
			await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS + 10 * DRAIN_STUCK_CHECK_MS);
			expect(limits).toEqual([]);
			expect(stuck()).toBe(0);
			expect(released()).toBe(0);
		},
	);

	it("#given a host disposed by its own limit announcement #when the checks would follow #then none runs", async () => {
		const { handover, limits, stuck } = handedOver(
			COMPLETED,
			() => false,
			(self) => self.dispose(),
		);
		await handover.begin(REQUEST);
		await vi.advanceTimersByTimeAsync(IDLE_HANDOVER_WAIT_LIMIT_MS + 10 * DRAIN_STUCK_CHECK_MS);
		expect(limits).toEqual([IDLE_HANDOVER_WAIT_LIMIT_MS]);
		expect(stuck()).toBe(0);
	});

	it.each([
		["1500", 1500],
		["99999999999", IDLE_HANDOVER_LIMIT_MAX_MS],
		["1.5", IDLE_HANDOVER_WAIT_LIMIT_MS],
		["1e3", IDLE_HANDOVER_WAIT_LIMIT_MS],
		["-5", IDLE_HANDOVER_WAIT_LIMIT_MS],
		["0", IDLE_HANDOVER_WAIT_LIMIT_MS],
		[undefined, IDLE_HANDOVER_WAIT_LIMIT_MS],
	])("reads the operator's limit %s as %d ms", (value, expected) => {
		expect(idleHandoverLimitMs({ [IDLE_HANDOVER_LIMIT_MS_ENV]: value })).toBe(expected);
	});
});
