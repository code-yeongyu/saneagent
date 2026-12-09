/**
 * Shared rig of the senpi#8345 suites: a real supervised host on build A with a keyed held model (each turn holds until
 * `release(key)`), and the idle handover to build B that a CLI of build B asks for. Nothing about routing is mocked.
 */
import { spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { cp, lstat, readdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect } from "vitest";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { type HostCrashRecord, readHostCrashRecords } from "../../../src/modes/rpc/host-crash-record.ts";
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

/**
 * senpi#8453: where a failed case keeps its scratch (host logs, session files), one directory per scratch. CI uploads
 * this directory as an artifact when a coding-agent shard fails; it sits outside the OS temp dir the leak guard checks.
 */
const KEPT_SCRATCH_DIR = join(import.meta.dirname, "..", "..", "..", "test-artifacts", "8345");

/** Copies the scratch's files and directories (not its sockets) under `KEPT_SCRATCH_DIR` and names where. */
async function keepScratch(qa: GenerationScratch): Promise<void> {
	const kept = join(KEPT_SCRATCH_DIR, basename(qa.root));
	await cp(qa.root, kept, {
		recursive: true,
		verbatimSymlinks: true,
		filter: async (source) => {
			const entry = await lstat(source);
			return entry.isDirectory() || entry.isFile() || entry.isSymbolicLink();
		},
	});
	console.error(`[senpi#8453] kept the failed case's scratch at ${kept}`);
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

	/** A generation the case started itself; `cleanup` kills it with the rest. */
	track(pid: number): void {
		this.pids.push(pid);
	}

	connect(host: HandoverRig): Promise<JsonlPeer> {
		return connect(host, this.peers);
	}

	/** Asks build A to hand over to build B; the answer is the completed operation, while A's turns still run. */
	async handOver(host: HandoverRig): Promise<Successor> {
		const caller = await this.connect(host);
		const answer = dataOf(await caller.request(beginHandoverCommand(host), 120_000));
		expect(answer).toMatchObject({ operation_id: "op-1", state: "handover_completed" });
		const successor = answer.successor as Successor;
		this.pids.push(successor.pid);
		expect(successor.runtimeBuildId).toBe(host.buildB.runtimeBuildId);
		return successor;
	}

	/** `keepScratch`: the case failed, so its scratch is kept under `KEPT_SCRATCH_DIR` before it is deleted. */
	async cleanup(options: { keepScratch?: boolean } = {}): Promise<void> {
		for (const peer of this.peers.splice(0)) peer.destroy();
		for (const model of this.models.splice(0)) await model.close();
		for (const pid of this.pids.splice(0)) if (signalGeneration(pid, "SIGKILL")) await waitForPidGone(pid, 20_000);
		for (const qa of this.scratches.splice(0)) {
			await reapProcessesUnder(qa.root);
			if (options.keepScratch) await keepScratch(qa);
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
): Promise<HeldSession> {
	const opened = await peer.request({ id: `open-${key}`, type: "open_session", cwd });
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

/**
 * senpi#8453: what a predecessor that never exited was doing, for the failure message - its supervisor, the processes
 * under it and the sandbox, and the endpoint's logs (the scratch is deleted at cleanup unless the case failed).
 */
export async function predecessorStallReport(host: HandoverRig): Promise<string> {
	const dir = createHostDaemonPaths({ socket: host.qa.socket, agentDir: host.qa.agentDir }).dir;
	const [header = "", ...rows] = spawnSync("ps", ["-eo", "pid,ppid,stat,etimes,wchan:32,args"], {
		encoding: "utf8",
	}).stdout.split("\n");
	const related = rows.filter((row) => {
		const [pid, ppid] = row.trim().split(/\s+/).map(Number);
		return pid === host.firstPid || ppid === host.firstPid || row.includes(host.qa.root);
	});
	const logs = await Promise.all(
		(await readdir(dir).catch(() => [] as string[]))
			.filter((name) => name.endsWith(".log"))
			.map(async (name) => `--- ${name}\n${(await readFile(join(dir, name), "utf8").catch(String)).slice(-8_000)}`),
	);
	const title = `predecessor supervisor ${host.firstPid} still alive`;
	return [title, "--- processes", header, ...related, ...logs].join("\n");
}

/**
 * Resolves with the first `rpc-host-drain-overdue` record the endpoint's supervisor appends (senpi#7098): the
 * handoff grace of a drain expired. Subscribed before it checks, so a record written in between is not missed.
 */
export function drainOverdue(host: HandoverRig, timeoutMs: number): Promise<HostCrashRecord> {
	const dir = createHostDaemonPaths({ socket: host.qa.socket, agentDir: host.qa.agentDir }).dir;
	return new Promise((resolve, reject) => {
		const found = (): HostCrashRecord | undefined =>
			readHostCrashRecords(dir).find((record) => record.kind === "rpc-host-drain-overdue");
		const watcher = watch(dir, () => {
			const record = found();
			if (record !== undefined) settle(() => resolve(record));
		});
		const timer = setTimeout(
			() => settle(() => reject(new Error(`no drain-overdue record in ${dir} within ${timeoutMs} ms`))),
			timeoutMs,
		);
		const settle = (finish: () => void): void => {
			clearTimeout(timer);
			watcher.close();
			finish();
		};
		const already = found();
		if (already !== undefined) settle(() => resolve(already));
	});
}
