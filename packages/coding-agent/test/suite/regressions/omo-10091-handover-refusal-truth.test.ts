// oh-my-openagent#10091: while an idle handover was pending, every refused prompt said "new work is admitted by its
// successor" although no successor had been started, and nothing told the caller when this host would admit work again.
// The refusal now carries the handover's real state: no successor while pending, and the instant the wait limit reopens
// admission on this host.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handoverRefusal } from "../../../src/modes/rpc/host-handover-wire.ts";
import {
	HostIdleHandover,
	type IdleHandoverRequest,
	IDLE_HANDOVER_WAIT_LIMIT_MS,
} from "../../../src/modes/rpc/host-idle-handover.ts";

const REQUEST: IdleHandoverRequest = {
	operationId: "op-10091",
	ifInstanceId: "instance-10091",
	ifGeneration: 0,
	targetRuntimeBuildId: "sha256:new",
	launch: { command: "senpi", args: [] },
	hostArgs: [],
	env: {},
};

const STARTED_AT = Date.UTC(2026, 11, 8, 6, 0, 0);

beforeEach(() => {
	vi.useFakeTimers({ now: STARTED_AT });
});
afterEach(() => {
	vi.useRealTimers();
});

describe("oh-my-openagent#10091: a pending handover's refusal tells the truth", () => {
	it("#given a busy host with a pending handover #when new work is refused #then it names no successor and the instant admission reopens", async () => {
		const handover = new HostIdleHandover({
			identity: () => ({ instanceId: "instance-10091", generation: 0, runtimeBuildId: "sha256:old" }),
			isIdle: () => false,
			perform: async () => ({ ok: false, reason: "unexpected" }),
		});
		await handover.begin(REQUEST);
		const view = handover.view();
		if (view === undefined) throw new Error("no pending handover");

		const refusal = handoverRefusal({ id: "p1", type: "prompt" }, view);

		expect(refusal).toMatchObject({
			id: "p1",
			success: false,
			errorCode: "handover_pending",
			errorData: {
				state: "handover_pending",
				operationId: "op-10091",
				targetRuntimeBuildId: "sha256:new",
				successor: null,
				admitsAgainAt: new Date(STARTED_AT + IDLE_HANDOVER_WAIT_LIMIT_MS).toISOString(),
			},
		});
		expect(refusal).toMatchObject({ error: expect.stringMatching(/^handover_pending: /) });
		expect(refusal).not.toMatchObject({ error: expect.stringContaining("admitted by its successor") });
		handover.dispose();
	});
});
