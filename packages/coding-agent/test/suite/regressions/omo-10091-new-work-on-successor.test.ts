// oh-my-openagent#10091 / senpi#8345: replaces the `handover_pending` refusal test of #8342. A prompt arriving while a
// handover drains is never refused by the old host: the handover hands the socket to a proven successor first, and the
// status every client reads names that successor as the one serving new work. The real-supervisor proof that such a
// prompt runs on the successor is `8345-successor-admits-during-drain.test.ts`.
import { describe, expect, it } from "vitest";
import { HostCoreGate } from "../../../src/modes/rpc/host-core-gate.ts";
import type { IdleHandoverRequest } from "../../../src/modes/rpc/host-idle-handover.ts";
import type { RpcCommand, RpcResponse } from "../../../src/modes/rpc/rpc-types.ts";

const REQUEST: IdleHandoverRequest = {
	operationId: "op-10091",
	ifInstanceId: "instance-10091",
	ifGeneration: 0,
	targetRuntimeBuildId: "sha256:new",
	launch: { command: "senpi", args: [] },
	hostArgs: [],
	env: {},
};
const SUCCESSOR = { pid: 2, instanceId: "instance-next", generation: 1, runtimeBuildId: "sha256:new" };

describe("oh-my-openagent#10091: new work during a handover goes to the successor", () => {
	it("#given a completed handover #when a prompt arrives during the drain #then it is admitted, never refused, and status names the successor", async () => {
		const routed: string[] = [];
		const gate = new HostCoreGate(
			async (command) => {
				routed.push(command.type);
				return command.type === "get_protocol_info"
					? ({ id: command.id, type: "response", command: command.type, success: true, data: {} } as RpcResponse)
					: ({ id: command.id, type: "response", command: command.type, success: true } as RpcResponse);
			},
			{
				handover: {
					identity: () => ({ instanceId: "instance-10091", generation: 0, runtimeBuildId: "sha256:old" }),
					perform: async () => ({ ok: true, successor: SUCCESSOR }),
				},
			},
		);
		expect(await gate.handover?.begin(REQUEST)).toMatchObject({ view: { state: "handover_completed" } });

		const answer = await gate.dispatch({ id: "p1", type: "prompt", sessionId: "s1", message: "new" } as RpcCommand);
		expect(answer).toMatchObject({ success: true });
		expect(answer).not.toHaveProperty("errorCode");
		expect(await gate.dispatch({ id: "info", type: "get_protocol_info" } as RpcCommand)).toMatchObject({
			data: { handover: { state: "handover_completed", successor: SUCCESSOR } },
		});
		expect(routed).toEqual(["prompt", "get_protocol_info"]);
	});
});
