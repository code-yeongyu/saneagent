/**
 * omo#10091: a conditional idle handover (`host handoff --when idle`) refused every new prompt with `handover_pending`
 * until the predecessor's LAST turn ended, and only then started the successor: one long session froze all new work.
 * The host now starts and verifies the successor first, so new sessions land on it at once, while the sessions that are
 * busy finish on the predecessor, which exits at its last session or at the handover limit.
 *
 * Security class (host routing): a session is served by ONE generation at a time. These cases drive real supervisors
 * and real hosts over the public socket; nothing about routing is mocked.
 */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { signalGeneration } from "../../../src/modes/rpc/host-stop.ts";
import {
	type GenerationScratch,
	HeldAnthropicModel,
	type JsonlPeer,
	openedSessionId,
	processAlive,
	reapProcessesUnder,
	type WireRecord,
	waitForPidGone,
} from "../../helpers/rpc-generation-support.ts";
import {
	beginHandoverCommand,
	connect,
	dataOf,
	type HandoverRig,
	startHandoverRig,
} from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import { type DelegatedHost, startHost } from "../rpc-delegated-host-support.ts";
import { runOp } from "../rpc-machine-op-support.ts";

const scratches: GenerationScratch[] = [];
const peers: JsonlPeer[] = [];
const models: HeldAnthropicModel[] = [];
const pids: number[] = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) peer.destroy();
	for (const model of models.splice(0)) await model.close();
	for (const pid of pids.splice(0)) if (signalGeneration(pid, "SIGKILL")) await waitForPidGone(pid, 20_000);
	for (const qa of scratches.splice(0)) {
		await reapProcessesUnder(qa.root);
		await rm(qa.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
}, 120_000);

interface Successor {
	readonly pid: number;
	readonly instanceId: string;
	readonly runtimeBuildId: string;
}

async function rig(label: string, held: HeldAnthropicModel, env?: Record<string, string>): Promise<HandoverRig> {
	const started = await startHandoverRig(label, held.origin, env);
	scratches.push(started.qa);
	pids.push(started.firstPid);
	return started;
}

/** Opens a session and starts a turn the model holds until `held.release(key)`. */
async function heldTurn(
	peer: JsonlPeer,
	held: HeldAnthropicModel,
	cwd: string,
	key: string,
): Promise<{ readonly sessionId: string; readonly sessionFile: string; readonly durableId: string }> {
	const opened = await peer.request({ id: `open-${key}`, type: "open_session", cwd });
	const sessionId = openedSessionId(opened);
	const started = peer.waitFor((record) => record.type === "agent_start" && record.sessionId === sessionId);
	const arrived = held.arrived(key);
	await peer.request({ id: `prompt-${key}`, type: "prompt", sessionId, message: `[hold:${key}] old work` });
	await Promise.all([started, arrived]);
	const state = (opened.data as WireRecord).state as { sessionFile: string; sessionId: string };
	return { sessionId, sessionFile: state.sessionFile, durableId: state.sessionId };
}

async function handOver(host: HandoverRig): Promise<Successor> {
	const caller = await connect(host, peers);
	const answer = dataOf(await caller.request(beginHandoverCommand(host), 120_000));
	expect(answer).toMatchObject({ operation_id: "op-1", state: "handover_completed" });
	const successor = answer.successor as Successor;
	pids.push(successor.pid);
	expect(successor.runtimeBuildId).toBe(host.buildB.runtimeBuildId);
	return successor;
}

interface SessionRow {
	readonly sessionPath?: string;
	readonly hostInstanceId?: string;
}

async function sessionRows(peer: JsonlPeer, id: string): Promise<readonly SessionRow[]> {
	return dataOf(await peer.request({ id, type: "list_sessions" })).sessions as SessionRow[];
}

describe.skipIf(process.platform === "win32")("omo#10091: an idle handover overlaps the generations", () => {
	it("serves new work on the successor while old turns finish on the predecessor, which exits at its last session", async () => {
		const held = await HeldAnthropicModel.start({ keyed: true });
		models.push(held);
		const host = await rig("10091-overlap", held);
		const worker = await connect(host, peers);
		const first = await heldTurn(worker, held, host.qa.cwd, "first");
		const second = await heldTurn(worker, held, host.qa.cwd, "second");

		// The successor is started and verified while both turns are still running.
		const successor = await handOver(host);
		expect(processAlive(host.firstPid)).toBe(true);
		// Input queued on a busy session of the predecessor is admitted there, not refused.
		expect(
			await worker.request({
				id: "queued",
				type: "follow_up",
				sessionId: first.sessionId,
				message: "queued during the handover",
			}),
		).toMatchObject({ success: true });

		// A new client reaches the successor, and new work runs there during the overlap.
		const fresh = await connect(host, peers);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
		const newcomer = openedSessionId(await fresh.request({ id: "open-new", type: "open_session", cwd: host.qa.cwd }));
		const newcomerEnded = fresh.waitFor((record) => record.type === "agent_end" && record.sessionId === newcomer);
		expect(
			await fresh.request({ id: "prompt-new", type: "prompt", sessionId: newcomer, message: "new work" }),
		).toMatchObject({ success: true });
		await newcomerEnded;
		// Each session is served by one generation: the successor lists the predecessor's sessions only as routes to it.
		const onPredecessor = (await sessionRows(worker, "list-old")).map((row) => row.sessionPath);
		expect(onPredecessor.sort()).toEqual([first.sessionFile, second.sessionFile].sort());
		const onSuccessor = await sessionRows(fresh, "list-new");
		const servedBy = (path: string) =>
			onSuccessor.filter((row) => row.sessionPath === path).map((row) => row.hostInstanceId);
		expect(servedBy(first.sessionFile)).toEqual([host.instanceId]);
		expect(servedBy(second.sessionFile)).toEqual([host.instanceId]);
		const newcomerPath = onSuccessor.find((row) => !onPredecessor.includes(row.sessionPath))?.sessionPath;
		expect(newcomerPath).toBeDefined();

		// Opening a session the predecessor still runs, through the successor, reaches that one live runtime
		// (still streaming its held turn), never a second runtime over the same transcript.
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

		// The first old session finishes its turn and its queued input on the predecessor, then is parked there.
		const firstParked = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === first.sessionId,
			60_000,
		);
		held.release("first");
		expect(await firstParked).toMatchObject({ reason: "handoff_parked", sessionPath: first.sessionFile });
		expect(processAlive(host.firstPid)).toBe(true);

		// It reopens on the successor with its whole transcript, the queued input included.
		const reopened = openedSessionId(
			await fresh.request({ id: "reopen", type: "open_session", cwd: host.qa.cwd, sessionPath: first.sessionFile }),
		);
		const transcript = JSON.stringify(
			await fresh.request({ id: "messages", type: "get_messages", sessionId: reopened }),
		);
		expect(transcript).toContain("old work");
		expect(transcript).toContain("queued during the handover");

		// The predecessor exits once its last session ends; the successor keeps serving.
		held.release("second");
		expect(await waitForPidGone(host.firstPid, 60_000)).toBe(true);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
	}, 300_000);

	it("ends a predecessor whose turn outlives the handover limit, and the successor keeps serving", async () => {
		const held = await HeldAnthropicModel.start({ keyed: true });
		models.push(held);
		const host = await rig("10091-limit", held, { SENPI_RPC_IDLE_HANDOVER_LIMIT_MS: "1000" });
		const worker = await connect(host, peers);
		const stuck = await heldTurn(worker, held, host.qa.cwd, "stuck");
		const ended = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === stuck.sessionId,
			60_000,
		);

		const successor = await handOver(host);

		expect(await ended).toMatchObject({ reason: "host_shutdown" });
		expect(await waitForPidGone(host.firstPid, 60_000)).toBe(true);
		expect((await probeSandboxHost(host.qa))?.instanceId).toBe(successor.instanceId);
	}, 240_000);
});

describe("omo#10091: a drained host keeps running machine work", () => {
	let host: DelegatedHost | undefined;
	afterEach(async () => {
		await host?.dispose();
		host = undefined;
	});

	it("exits only once its live machine terminal ends (senpi#6752)", async () => {
		let exits = 0;
		const exited = Promise.withResolvers<void>();
		host = await startHost({
			idle: {
				emptyExitMs: Number.POSITIVE_INFINITY,
				onEmptyExit: () => {
					exits += 1;
					exited.resolve();
				},
			},
		});
		const peer = await host.proven();
		const root = join(host.scratch, "work");
		await mkdir(root);
		const started = await runOp(peer, "exec_command", { command: "cat", yield_ms: 250 }, { root });
		const handle_id = (started.data as { response: { handleId: unknown } }).response.handleId;

		await host.core.router.beginDrain();
		expect(exits).toBe(0);
		await runOp(peer, "kill_terminal", { handle_id }, { root });
		await exited.promise;
		expect(exits).toBe(1);
	});
});
