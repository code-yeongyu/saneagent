// senpi#8345: the successor starts while this host keeps serving, so a successor that fails to start, or dies before it
// is ready, must leave this host admitting with no window where nobody admits and no prompt lost. The host's own gate is
// driven with a held `perform` seam: the switch is observed mid-flight, then failed, without timers or sleeps.
import { describe, expect, it } from "vitest";
import { HostCoreGate } from "../../../src/modes/rpc/host-core-gate.ts";
import type { HandoverOutcome, IdleHandoverRequest } from "../../../src/modes/rpc/host-idle-handover.ts";
import type { RpcCommand, RpcResponse } from "../../../src/modes/rpc/rpc-types.ts";

const REQUEST: IdleHandoverRequest = {
	operationId: "op-8345",
	ifInstanceId: "instance-8345",
	ifGeneration: 0,
	targetRuntimeBuildId: "sha256:new",
	launch: { command: "senpi", args: [] },
	hostArgs: [],
	env: {},
};

function prompt(id: string): RpcCommand {
	return { id, type: "prompt", sessionId: "session-1", message: id } as RpcCommand;
}

function hostWithHeldSwitch() {
	const switching = Promise.withResolvers<HandoverOutcome>();
	const routed: string[] = [];
	const machine: string[] = [];
	const gate = new HostCoreGate(
		async (command) => {
			routed.push(command.id ?? "");
			return { id: command.id, type: "response", command: command.type, success: true } as RpcResponse;
		},
		{
			handover: {
				identity: () => ({ instanceId: "instance-8345", generation: 0, runtimeBuildId: "sha256:old" }),
				perform: () => switching.promise,
			},
			machineWork: { busy: () => false, hold: () => machine.push("hold"), release: () => machine.push("release") },
		},
	);
	return { gate, switching, routed, machine };
}

describe("senpi#8345: a successor that does not come up fails closed to this host", () => {
	it("#given a switch in flight #when a prompt arrives and the successor then fails before it is ready #then the prompt ran here and this host keeps admitting", async () => {
		const { gate, switching, routed, machine } = hostWithHeldSwitch();
		const begun = gate.handover?.begin(REQUEST);
		expect(gate.handover?.view()).toMatchObject({ state: "handover_switching" });

		expect(await gate.dispatch(prompt("during-switch"))).toMatchObject({ success: true });
		switching.resolve({ ok: false, reason: "successor_unavailable: exited before it answered" });

		expect(await begun).toMatchObject({
			view: { state: "handover_blocked", reason: "successor_unavailable: exited before it answered" },
		});
		expect(await gate.dispatch(prompt("after-failure"))).toMatchObject({ success: true });
		expect(routed).toEqual(["during-switch", "after-failure"]);
		expect(machine).toEqual(["hold", "release"]);
	});

	it("#given a successor launch that throws #when the switch settles #then the handover is blocked and machine work is admitted again", async () => {
		const { gate, switching, routed, machine } = hostWithHeldSwitch();
		const begun = gate.handover?.begin(REQUEST);
		switching.reject(new Error("successor died during readiness"));

		expect(await begun).toMatchObject({
			view: { state: "handover_blocked", reason: expect.stringMatching(/^successor_unavailable: /) },
		});
		expect(await gate.dispatch(prompt("after-crash"))).toMatchObject({ success: true });
		expect(routed).toEqual(["after-crash"]);
		expect(machine).toEqual(["hold", "release"]);
	});

	it("#given a blocked handover #when it is asked for again #then a new switch may start", async () => {
		const { gate, switching } = hostWithHeldSwitch();
		const begun = gate.handover?.begin(REQUEST);
		switching.resolve({ ok: false, reason: "successor_unavailable: exited" });
		await begun;
		expect(gate.handover?.begin({ ...REQUEST, operationId: "op-8345-again" })).toBeInstanceOf(Promise);
		expect(gate.handover?.view()).toMatchObject({ operationId: "op-8345-again", state: "handover_switching" });
	});
});
