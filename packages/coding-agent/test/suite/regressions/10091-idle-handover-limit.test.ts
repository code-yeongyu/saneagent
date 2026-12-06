/**
 * omo#10091 (security review N1, N2, R1): an idle handover never ends a running turn or a live machine terminal on the
 * predecessor. At the handover limit the predecessor announces `host_handover_limit` and refuses new turns on idle
 * sessions (`host_draining { reason: "handover_limit" }`), while steering and follow-ups into a running turn pass:
 * steering runs on the predecessor, follow-ups stay journaled for the successor, the session parks when its turn and
 * steering finish, and the successor reopens it and runs the follow-up to `agent_end`. The predecessor exits after its
 * last running work. Real supervisors and hosts, driven in order; the handover past its limit is the shared setup.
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
	openedSessionId,
	processAlive,
	type WireRecord,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import { dataOf, type HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import { machineOpRecord } from "../rpc-machine-op-support.ts";
import { type HeldSession, heldTurn, OverlapLane, type Successor, sessionRows } from "./10091-idle-handover-support.ts";

describe.skipIf(process.platform === "win32")("omo#10091: the handover limit never ends live work", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let held: HeldAnthropicModel;
	let worker: JsonlPeer;
	let operator: JsonlPeer;
	let fresh: JsonlPeer;
	let running: HeldSession;
	let successor: Successor;
	let limitRecord: WireRecord;
	let op: (id: string, name: string, args: Record<string, unknown>) => Promise<WireRecord>;
	let handle_id: unknown;

	beforeAll(async () => {
		({ host, held } = await lane.start("10091-limit", { [IDLE_HANDOVER_LIMIT_MS_ENV]: "1000" }));
		worker = await lane.connect(host);
		running = await heldTurn(worker, held, host.qa.cwd, "running", { retainOnDisconnect: true });
		operator = await JsonlPeer.connectProven(host.qa.socket, host.qa.agentDir);
		lane.peers.push(operator);
		const root = join(host.qa.root, "work");
		await mkdir(root);
		op = (id, name, args) => operator.request({ id, ...machineOpRecord(name, args, { root }) });
		const terminal = dataOf(await op("open-terminal", "exec_command", { command: "cat", yield_ms: 250 }));
		handle_id = (terminal.response as { handleId: unknown }).handleId;
		const limitReached = worker.waitFor((record) => record.type === "host_handover_limit", 60_000);
		successor = await lane.handOver(host);
		fresh = await lane.connect(host);
		limitRecord = await limitReached;
	}, 240_000);
	afterAll(() => lane.cleanup(), 120_000);

	it("announces the limit, refuses new-turn commands, and admits steer and follow_up into the running turn", async () => {
		expect(limitRecord).toMatchObject({ instanceId: host.instanceId, limitMs: 1000 });
		for (const type of ["bash", "compact", "resume_session"])
			expect(
				await worker.request({
					id: `refuse-${type}`,
					type,
					sessionId: running.sessionId,
					...(type === "bash" ? { command: "echo no" } : {}),
				}),
			).toMatchObject({ success: false, error: "host_draining", errorData: { reason: "handover_limit" } });
		expect(
			await worker.request({
				id: "refuse-missing",
				type: "follow_up",
				sessionId: "no-such-session",
				message: "not running",
			}),
		).toMatchObject({ success: false, error: "host_draining", errorData: { reason: "handover_limit" } });
		expect(
			await worker.request({
				id: "late-steer",
				type: "steer",
				sessionId: running.sessionId,
				message: "steer past the limit",
			}),
		).toMatchObject({ success: true });
		expect(
			await worker.request({
				id: "late-follow-up",
				type: "follow_up",
				sessionId: running.sessionId,
				message: "[hold:followup] follow-up for successor",
			}),
		).toMatchObject({ success: true });
		expect(
			dataOf(await worker.request({ id: "still-running", type: "get_state", sessionId: running.sessionId })),
		).toMatchObject({ isStreaming: true });
		expect(processAlive(host.firstPid)).toBe(true);
	});

	it("parks after its turn and steering end, runs the follow-up on the successor, and keeps the live terminal", async () => {
		const parked = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === running.sessionId,
			60_000,
		);
		const followUpOnModel = held.arrived("followup");
		held.release("running");
		expect(await parked).toMatchObject({ reason: "handoff_parked", sessionPath: running.sessionFile });
		// The follow-up was held past the limit on the predecessor and starts once the successor reopens the park.
		await followUpOnModel;

		// Successor now owns the session; predecessor no longer lists it (worker closed on park, operator stays on predecessor).
		const onPredecessor = await sessionRows(operator, "list-old-after");
		expect(onPredecessor.some((row) => row.sessionPath === running.sessionFile)).toBe(false);
		const onSuccessor = await sessionRows(fresh, "list-new-after");
		expect(
			onSuccessor.filter((row) => row.sessionPath === running.sessionFile).map((row) => row.hostInstanceId),
		).toEqual([successor.instanceId]);

		const attached = openedSessionId(
			await fresh.request({
				id: "attach-on-successor",
				type: "open_session",
				cwd: host.qa.cwd,
				sessionPath: running.sessionFile,
			}),
		);
		const followUpEnded = fresh.waitFor(
			(record) => record.type === "agent_end" && record.sessionId === attached,
			60_000,
		);
		held.release("followup");
		await followUpEnded;

		const transcript = JSON.stringify(
			await fresh.request({ id: "messages-after", type: "get_messages", sessionId: attached }),
		);
		expect(transcript).toContain("old work");
		expect(transcript).toContain("steer past the limit");
		expect(transcript).toContain("follow-up for successor");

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
