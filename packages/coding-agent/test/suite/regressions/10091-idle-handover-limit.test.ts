/**
 * omo#10091 (security review N1, N2): an idle handover never ends a running turn or a live machine terminal on the
 * predecessor. At the handover limit the predecessor only stops taking NEW turns (`host_handover_limit`, then
 * `host_draining { reason: "handover_limit" }`); each session parks once its running turn ends, and the predecessor exits
 * after its last running work. The limit an operator sets is clamped and validated, and status reports the one in effect.
 * Real supervisors and hosts, driven in order; the handover past its limit is the shared setup.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	IDLE_HANDOVER_LIMIT_MAX_MS,
	IDLE_HANDOVER_LIMIT_MS_ENV,
	IDLE_HANDOVER_WAIT_LIMIT_MS,
} from "../../../src/modes/rpc/host-handover-drain-limit.ts";
import {
	type HeldAnthropicModel,
	JsonlPeer,
	processAlive,
	type WireRecord,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import { dataOf, type HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import { machineOpRecord } from "../rpc-machine-op-support.ts";
import { type HeldSession, heldTurn, OverlapLane, type Successor } from "./10091-idle-handover-support.ts";

describe.skipIf(process.platform === "win32")("omo#10091: the handover limit never ends live work", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let held: HeldAnthropicModel;
	let worker: JsonlPeer;
	let running: HeldSession;
	let successor: Successor;
	let limitRecord: WireRecord;
	let op: (id: string, name: string, args: Record<string, unknown>) => Promise<WireRecord>;
	let handle_id: unknown;

	beforeAll(async () => {
		({ host, held } = await lane.start("10091-limit", { [IDLE_HANDOVER_LIMIT_MS_ENV]: "1000" }));
		worker = await lane.connect(host);
		running = await heldTurn(worker, held, host.qa.cwd, "running");
		const operator = await JsonlPeer.connectProven(host.qa.socket, host.qa.agentDir);
		lane.peers.push(operator);
		const root = join(host.qa.root, "work");
		await mkdir(root);
		op = (id, name, args) => operator.request({ id, ...machineOpRecord(name, args, { root }) });
		const terminal = dataOf(await op("open-terminal", "exec_command", { command: "cat", yield_ms: 250 }));
		handle_id = (terminal.response as { handleId: unknown }).handleId;
		const limitReached = worker.waitFor((record) => record.type === "host_handover_limit", 60_000);
		successor = await lane.handOver(host);
		limitRecord = await limitReached;
	}, 240_000);
	afterAll(() => lane.cleanup(), 120_000);

	it("announces the limit and refuses new turns on the predecessor, while its turn keeps running", async () => {
		expect(limitRecord).toMatchObject({ instanceId: host.instanceId, limitMs: 1000 });
		for (const type of ["follow_up", "steer"])
			expect(
				await worker.request({
					id: `late-${type}`,
					type,
					sessionId: running.sessionId,
					message: "after the limit",
				}),
			).toMatchObject({ success: false, error: "host_draining", errorData: { reason: "handover_limit" } });
		expect(
			dataOf(await worker.request({ id: "still-running", type: "get_state", sessionId: running.sessionId })),
		).toMatchObject({ isStreaming: true });
		expect(processAlive(host.firstPid)).toBe(true);
	});

	it("parks the session once its turn ends and keeps the live machine terminal and the host", async () => {
		const parked = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === running.sessionId,
		);
		held.release("running");
		expect(await parked).toMatchObject({ reason: "handoff_parked", sessionPath: running.sessionFile });
		expect(dataOf(await op("terminal-alive", "wait_for_command", { handle_id, yield_ms: 250 }))).toMatchObject({
			response: { state: "running" },
		});
		expect(processAlive(host.firstPid)).toBe(true);
	});

	it("exits the predecessor once the terminal ends, and the successor keeps serving", async () => {
		const gone = waitForPidGone(host.firstPid, 25_000);
		await op("end-terminal", "kill_terminal", { handle_id });
		expect(await gone).toBe(true);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
	});
});

for (const [value, expected] of [
	["99999999999", IDLE_HANDOVER_LIMIT_MAX_MS],
	["1.5", IDLE_HANDOVER_WAIT_LIMIT_MS],
] as const)
	describe.skipIf(process.platform === "win32")(`omo#10091: the operator limit ${value}`, () => {
		const lane = new OverlapLane();
		let reported: unknown;
		beforeAll(async () => {
			const { host } = await lane.start("10091-clamp", { [IDLE_HANDOVER_LIMIT_MS_ENV]: value });
			reported = (await lane.handOver(host)).drainLimitMs;
		}, 240_000);
		afterAll(() => lane.cleanup(), 120_000);

		it(`is reported in effect as ${expected} ms`, () => {
			expect(reported).toBe(expected);
		});
	});
