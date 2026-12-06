/**
 * Shared rig of the omo#10091 suites: a real supervised host on build A with a keyed held model (each turn holds until
 * `release(key)`), and the idle handover to build B that a CLI of build B asks for. Nothing about routing is mocked.
 */
import { rm } from "node:fs/promises";
import { expect } from "vitest";
import { signalGeneration } from "../../../src/modes/rpc/host-stop.ts";
import {
	type GenerationScratch,
	HeldAnthropicModel,
	type JsonlPeer,
	openedSessionId,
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

export interface Successor {
	readonly pid: number;
	readonly instanceId: string;
	readonly runtimeBuildId: string;
}

export interface HeldSession {
	readonly sessionId: string;
	readonly sessionFile: string;
	readonly durableId: string;
}

export interface SessionRow {
	readonly sessionId: string;
	readonly durableSessionId?: string;
	readonly sessionPath?: string;
	readonly hostInstanceId?: string;
}

/** What one case started; `cleanup` ends all of it, whatever the case left running. */
export class OverlapLane {
	readonly peers: JsonlPeer[] = [];
	private readonly scratches: GenerationScratch[] = [];
	private readonly models: HeldAnthropicModel[] = [];
	private readonly pids: number[] = [];

	async start(label: string, env?: Record<string, string>): Promise<{ host: HandoverRig; held: HeldAnthropicModel }> {
		const held = await HeldAnthropicModel.start({ keyed: true });
		this.models.push(held);
		const host = await startHandoverRig(label, held.origin, env);
		this.scratches.push(host.qa);
		this.pids.push(host.firstPid);
		return { host, held };
	}

	connect(host: HandoverRig): Promise<JsonlPeer> {
		return connect(host, this.peers);
	}

	async handOver(host: HandoverRig): Promise<Successor & { readonly drainLimitMs: unknown }> {
		const caller = await this.connect(host);
		const answer = dataOf(await caller.request(beginHandoverCommand(host), 120_000));
		expect(answer).toMatchObject({ operation_id: "op-1", state: "handover_completed" });
		const successor = answer.successor as Successor;
		this.pids.push(successor.pid);
		expect(successor.runtimeBuildId).toBe(host.buildB.runtimeBuildId);
		return { ...successor, drainLimitMs: answer.drain_limit_ms };
	}

	async cleanup(): Promise<void> {
		for (const peer of this.peers.splice(0)) peer.destroy();
		for (const model of this.models.splice(0)) await model.close();
		for (const pid of this.pids.splice(0)) if (signalGeneration(pid, "SIGKILL")) await waitForPidGone(pid, 20_000);
		for (const qa of this.scratches.splice(0)) {
			await reapProcessesUnder(qa.root);
			await rm(qa.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
		}
	}
}

/** Opens a session and starts a turn the model holds until `held.release(key)`. */
export async function heldTurn(
	peer: JsonlPeer,
	held: HeldAnthropicModel,
	cwd: string,
	key: string,
	options?: { readonly retainOnDisconnect?: boolean },
): Promise<HeldSession> {
	const opened = await peer.request({
		id: `open-${key}`,
		type: "open_session",
		cwd,
		...(options?.retainOnDisconnect ? { retain_on_disconnect: true } : {}),
	});
	const sessionId = openedSessionId(opened);
	const started = peer.waitFor((record) => record.type === "agent_start" && record.sessionId === sessionId);
	const arrived = held.arrived(key);
	await peer.request({ id: `prompt-${key}`, type: "prompt", sessionId, message: `[hold:${key}] old work` });
	await Promise.all([started, arrived]);
	const state = (opened.data as WireRecord).state as { sessionFile: string; sessionId: string };
	return { sessionId, sessionFile: state.sessionFile, durableId: state.sessionId };
}

export async function sessionRows(peer: JsonlPeer, id: string): Promise<readonly SessionRow[]> {
	return dataOf(await peer.request({ id, type: "list_sessions" })).sessions as SessionRow[];
}
