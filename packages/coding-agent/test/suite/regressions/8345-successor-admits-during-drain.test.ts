/**
 * senpi#8345 (oh-my-openagent#10091): during a runtime-identity handover (`host handoff --when idle`) the successor takes
 * new work at once while the old host drains its running sessions. A running session stays on the old host until it
 * settles and is never run on both; it moves to the successor only after it settles. The drain's bound is the
 * ordinary handoff grace, exactly as for any generation handoff: it is recorded, and it ends no turn.
 *
 * Security class (host routing). Real supervisors and hosts over the public socket; nothing about routing is mocked.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readHostStatus } from "../../../src/modes/rpc/host-status.ts";
import type { HeldAnthropicModel, JsonlPeer } from "../../helpers/rpc-generation-support.ts";
import { openedSessionId, processAlive, waitForPidGone } from "../../helpers/rpc-generation-support.ts";
import { dataOf, type HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import {
	drainOverdue,
	type HeldSession,
	heldTurn,
	OverlapLane,
	type Successor,
	sessionRows,
} from "./8345-drain-overlap-support.ts";

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

describe.skipIf(process.platform === "win32")("senpi#8345: the successor admits new work during the drain", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let held: HeldAnthropicModel;
	let worker: JsonlPeer;
	let fresh: JsonlPeer;
	let first: HeldSession;
	let second: HeldSession;
	let successor: Successor;

	beforeAll(async () => {
		({ host, held } = await lane.start("8345-overlap"));
		worker = await lane.connect(host);
		first = await heldTurn(worker, held, host.qa.cwd, "first");
		second = await heldTurn(worker, held, host.qa.cwd, "second");
		successor = await lane.handOver(host);
		fresh = await lane.connect(host);
	}, 240_000);
	afterAll(() => lane.cleanup(), 120_000);

	it("runs a new prompt on the successor while both old turns still run on the predecessor", async () => {
		expect(processAlive(host.firstPid)).toBe(true);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
		const newcomer = openedSessionId(await fresh.request({ id: "open-new", type: "open_session", cwd: host.qa.cwd }));
		const ended = fresh.waitFor((record) => record.type === "agent_end" && record.sessionId === newcomer);
		expect(
			await fresh.request({ id: "prompt-new", type: "prompt", sessionId: newcomer, message: "new work" }),
		).toMatchObject({ success: true });
		await ended;
		const row = (await sessionRows(fresh, "list-newcomer")).find((candidate) => candidate.sessionId === newcomer);
		expect(row?.hostInstanceId).toBe(successor.instanceId);
		for (const session of [first, second])
			expect(
				dataOf(
					await worker.request({
						id: `busy-${session.sessionId}`,
						type: "get_state",
						sessionId: session.sessionId,
					}),
				),
			).toMatchObject({ isStreaming: true });
	});

	it("keeps a running session on the predecessor alone: racing input reaches its one runtime, never a second", async () => {
		const onSuccessor = await sessionRows(fresh, "list-during");
		expect(
			onSuccessor.filter((row) => row.sessionPath === first.sessionFile).map((row) => row.hostInstanceId),
		).toEqual([host.instanceId]);
		const routed = openedSessionId(
			await fresh.request({
				id: "contested",
				type: "open_session",
				cwd: host.qa.cwd,
				sessionPath: first.sessionFile,
			}),
		);
		expect(dataOf(await fresh.request({ id: "routed-state", type: "get_state", sessionId: routed }))).toMatchObject({
			sessionId: first.durableId,
			isStreaming: true,
		});
		expect(
			await fresh.request({ id: "race-new", type: "follow_up", sessionId: routed, message: "race via successor" }),
		).toMatchObject({ success: true });
		expect(
			await worker.request({
				id: "race-old",
				type: "follow_up",
				sessionId: first.sessionId,
				message: "race via old",
			}),
		).toMatchObject({ success: true });
		expect(
			dataOf(await worker.request({ id: "queued", type: "get_follow_up_messages", sessionId: first.sessionId })),
		).toMatchObject({ messages: expect.arrayContaining([expect.anything(), expect.anything()]) });
	});

	it("moves the session to the successor only after it settles, with each racing input run exactly once", async () => {
		const parked = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === first.sessionId,
		);
		held.release("first");
		expect(await parked).toMatchObject({ reason: "handoff_parked", sessionPath: first.sessionFile });
		expect(processAlive(host.firstPid)).toBe(true);
		const reopened = openedSessionId(
			await fresh.request({ id: "reopen", type: "open_session", cwd: host.qa.cwd, sessionPath: first.sessionFile }),
		);
		const transcript = JSON.stringify(
			await fresh.request({ id: "messages", type: "get_messages", sessionId: reopened }),
		);
		expect(occurrences(transcript, "race via successor")).toBe(1);
		expect(occurrences(transcript, "race via old")).toBe(1);
		const rows = await sessionRows(fresh, "list-after");
		expect(rows.filter((row) => row.sessionPath === first.sessionFile).map((row) => row.hostInstanceId)).toEqual([
			successor.instanceId,
		]);
	});

	it("exits the predecessor once its last session settles while the successor keeps serving", async () => {
		const gone = waitForPidGone(host.firstPid, 25_000);
		held.release("second");
		expect(await gone).toBe(true);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
	});
});

describe.skipIf(process.platform === "win32")("senpi#8345: the drain timeout is the handoff grace, as before", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let held: HeldAnthropicModel;
	let worker: JsonlPeer;
	let running: HeldSession;
	let successor: Successor;

	beforeAll(async () => {
		({ host, held } = await lane.start("8345-grace", { SENPI_RPC_HANDOFF_GRACE_MS: "1000" }));
		worker = await lane.connect(host);
		running = await heldTurn(worker, held, host.qa.cwd, "long");
	}, 240_000);
	afterAll(() => lane.cleanup(), 120_000);

	it("records the overdue drain, ends no turn, and parks the session once it settles", async () => {
		const overdue = drainOverdue(host, 120_000);
		successor = await lane.handOver(host);
		expect(await overdue).toMatchObject({ kind: "rpc-host-drain-overdue", generation: host.instanceId });
		expect(
			dataOf(await worker.request({ id: "still-running", type: "get_state", sessionId: running.sessionId })),
		).toMatchObject({ isStreaming: true });
		const status = await readHostStatus({ socket: host.qa.socket, agentDir: host.qa.agentDir });
		expect(status.instanceId).toBe(successor.instanceId);
		expect(
			status.generations
				.filter((row) => row.alive)
				.map((row) => row.instanceId)
				.sort(),
		).toEqual([host.instanceId, successor.instanceId].sort());

		const parked = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === running.sessionId,
		);
		const gone = waitForPidGone(host.firstPid, 25_000);
		held.release("long");
		expect(await parked).toMatchObject({ reason: "handoff_parked" });
		expect(await gone).toBe(true);
	});
});
