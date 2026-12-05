/**
 * omo#10091: a conditional idle handover (`host handoff --when idle`) refused every new prompt with `handover_pending`
 * until the predecessor's LAST turn ended, and only then started the successor: one long session froze all new work.
 * The host now starts and verifies the successor first, so new sessions land on it at once, while the sessions that are
 * busy finish on the predecessor, which exits at its last session.
 *
 * Security class (host routing): a session is served by ONE generation at a time. These steps drive one real supervisor
 * pair over the public socket, in order; nothing about routing is mocked. The handover itself is the shared setup.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HeldAnthropicModel, JsonlPeer } from "../../helpers/rpc-generation-support.ts";
import { openedSessionId, processAlive, waitForPidGone } from "../../helpers/rpc-generation-support.ts";
import { dataOf, type HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import { type HeldSession, heldTurn, OverlapLane, type Successor, sessionRows } from "./10091-idle-handover-support.ts";

const lane = new OverlapLane();
let host: HandoverRig;
let held: HeldAnthropicModel;
let worker: JsonlPeer;
let fresh: JsonlPeer;
let first: HeldSession;
let second: HeldSession;
let successor: Successor;

describe.skipIf(process.platform === "win32")("omo#10091: an idle handover overlaps the generations", () => {
	beforeAll(async () => {
		({ host, held } = await lane.start("10091-overlap"));
		worker = await lane.connect(host);
		first = await heldTurn(worker, held, host.qa.cwd, "first");
		second = await heldTurn(worker, held, host.qa.cwd, "second");
		successor = await lane.handOver(host);
		fresh = await lane.connect(host);
	}, 240_000);
	afterAll(() => lane.cleanup(), 120_000);

	it("starts and verifies the successor while both old turns still run", async () => {
		expect(processAlive(host.firstPid)).toBe(true);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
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

	it("admits input queued on a busy predecessor session", async () => {
		expect(
			await worker.request({
				id: "queued",
				type: "follow_up",
				sessionId: first.sessionId,
				message: "queued during the handover",
			}),
		).toMatchObject({ success: true });
	});

	it("runs a new session opened during the overlap on the successor", async () => {
		const newcomer = openedSessionId(await fresh.request({ id: "open-new", type: "open_session", cwd: host.qa.cwd }));
		const newcomerEnded = fresh.waitFor((record) => record.type === "agent_end" && record.sessionId === newcomer);
		expect(
			await fresh.request({ id: "prompt-new", type: "prompt", sessionId: newcomer, message: "new work" }),
		).toMatchObject({ success: true });
		await newcomerEnded;
	});

	it("serves each session from one generation: the successor lists and opens predecessor sessions as routes", async () => {
		const onPredecessor = (await sessionRows(worker, "list-old")).map((row) => row.sessionPath);
		expect(onPredecessor.sort()).toEqual([first.sessionFile, second.sessionFile].sort());
		const onSuccessor = await sessionRows(fresh, "list-new");
		const servedBy = (path: string) =>
			onSuccessor.filter((row) => row.sessionPath === path).map((row) => row.hostInstanceId);
		expect(servedBy(first.sessionFile)).toEqual([host.instanceId]);
		expect(servedBy(second.sessionFile)).toEqual([host.instanceId]);
		expect(onSuccessor.some((row) => !onPredecessor.includes(row.sessionPath))).toBe(true);
		// Opening by path through the successor reaches the one live runtime, never a second one over the transcript.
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
	});

	it("finishes the turn and its queued input on the predecessor, then reopens the session on the successor", async () => {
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
		expect(transcript).toContain("old work");
		expect(transcript).toContain("queued during the handover");
	});

	it("exits the predecessor once its last session ends while the successor keeps serving", async () => {
		const gone = waitForPidGone(host.firstPid, 25_000);
		held.release("second");
		expect(await gone).toBe(true);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
	});
});
