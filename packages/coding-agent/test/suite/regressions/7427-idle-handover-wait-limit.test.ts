// senpi#7427: a pending `host handoff --when idle` held all new work back until the host's next idle point, so a host
// whose sessions kept working refused every prompt, steer and wake. senpi#7427 bounded that wait; senpi#8345 removed it:
// the host starts its successor at once, so there is no wait left to expire and nothing to refuse. The drain that
// follows is bounded by the handoff grace like every generation handoff (`8345-successor-admits-during-drain.test.ts`).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostIdleHandover, type IdleHandoverRequest } from "../../../src/modes/rpc/host-idle-handover.ts";

const REQUEST: IdleHandoverRequest = {
	operationId: "op-7427",
	ifInstanceId: "instance-7427",
	ifGeneration: 0,
	targetRuntimeBuildId: "sha256:new",
	launch: { command: "senpi", args: [] },
	hostArgs: [],
	env: {},
};

const SUCCESSOR = { pid: 2, instanceId: "instance-next", generation: 1, runtimeBuildId: "sha256:new" };

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("senpi#7427 / senpi#8345: an idle handover never waits for idle", () => {
	it("#given a host whose sessions keep working #when a handover is asked for #then the successor starts at once and nothing expires later", async () => {
		const performed: IdleHandoverRequest[] = [];
		const released: string[] = [];
		const handover = new HostIdleHandover({
			identity: () => ({ instanceId: "instance-7427", generation: 0, runtimeBuildId: "sha256:old" }),
			perform: async (request) => {
				performed.push(request);
				return { ok: true, successor: SUCCESSOR };
			},
			releaseNewWork: () => released.push("released"),
		});

		expect(await handover.begin(REQUEST)).toMatchObject({
			view: { state: "handover_completed", successor: SUCCESSOR },
		});
		expect(performed).toEqual([REQUEST]);

		await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
		expect(handover.view()).toEqual({
			operationId: "op-7427",
			state: "handover_completed",
			targetRuntimeBuildId: "sha256:new",
			successor: SUCCESSOR,
		});
		expect(performed).toHaveLength(1);
		expect(released).toEqual([]);
	});

	it("#given a successor that does not come up #when the handover is blocked #then another operation may begin", async () => {
		const handover = new HostIdleHandover({
			identity: () => ({ instanceId: "instance-7427", generation: 0, runtimeBuildId: "sha256:old" }),
			perform: async () => ({ ok: false, reason: "successor_unavailable: exited" }),
		});
		expect(await handover.begin(REQUEST)).toMatchObject({ view: { state: "handover_blocked" } });
		expect(await handover.begin({ ...REQUEST, operationId: "op-7427-again" })).toMatchObject({
			view: { operationId: "op-7427-again", state: "handover_blocked" },
		});
	});
});
