import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { beforeEach } from "vitest";
import {
	createDaemonDirectories,
	createHostDaemonPaths,
	generationPaths,
	type HostGenerationPaths,
} from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { writeHostSettings } from "../../../src/modes/rpc/host-daemon-state.ts";
import { readProcessStartTime } from "../../../src/utils/process-identity.ts";
import { removeHostScratch } from "../../helpers/host-scratch-removal.ts";
import { processExitEvent } from "../../helpers/process-exit-event.ts";
import { type GenerationScratch, generationEnv, generationScratch } from "../../helpers/rpc-generation-support.ts";
import { processAlive } from "../../helpers/spawned-host-reaper.ts";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";

// The real supervisor and its socket host behind the #3054 fixture: started, awaited ready and released per case.

const fixture = join(import.meta.dirname, "../../fixtures/rpc-child-exit-supervisor.ts");
/** A message the case's own behavior produces. */
const MESSAGE_WAIT_MS = 20_000;
// senpi#8442: the supervisor and its host reporting ready is startup, not what a case asserts; a slow runner can spend
// most of a 30 s case timer on it. rigBeforeEach starts it before the case's timer, under its own bound.
const READINESS_MS = 60_000;
const RIG_BOUND_MS = 3 * READINESS_MS + 10_000;
/** Registered at spawn: a case that fails before its host is known still releases both fixture processes. */
interface Rig {
	readonly child: ChildProcess;
	readonly lease: Socket;
	hostPid: number | undefined;
	readonly qa: GenerationScratch;
}
const rigs: Rig[] = [];

async function childIdentityWritten(generation: HostGenerationPaths): Promise<void> {
	const watcher = watch(generation.dir);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			const check = async () => {
				const text = await readFile(generation.childPidFile, "utf8").catch((cause: NodeJS.ErrnoException) => {
					if (cause.code === "ENOENT") return undefined;
					throw cause;
				});
				if (text !== undefined && typeof JSON.parse(text).processStartTime === "string") resolve();
			};
			timer = setTimeout(
				() => reject(new Error(`child identity not written: ${generation.childPidFile}`)),
				READINESS_MS,
			);
			watcher.on("change", () => void check().catch(reject));
			watcher.once("error", reject);
			void check().catch(reject);
		});
	} finally {
		clearTimeout(timer);
		watcher.close();
	}
}

async function rig(mode: string) {
	const qa = generationScratch("3054");
	const paths = createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
	const instanceId = "child-exit";
	const generation = generationPaths(paths, instanceId);
	await createDaemonDirectories(paths);
	await writeHostSettings(paths, {
		socket: qa.socket,
		capabilities: [],
		coldStart: "persistent",
		idleExitMs: 60_000,
		generation: 0,
		instanceId,
	});
	const child = spawn(process.execPath, [fixture, mode, qa.socket, qa.agentDir], {
		env: {
			...hostSpawnEnv(),
			...generationEnv(qa),
			SENPI_CODING_AGENT_DIR: qa.agentDir,
			SENPI_RPC_HOST_INSTANCE_ID: instanceId,
		},
		// Slot 4 is the fixture's lifetime lease (#4746): its EOF ends the supervisor and its socket host.
		stdio: ["ignore", "ignore", "pipe", "ipc", "pipe"],
	});
	const lease = child.stdio[4];
	if (!child.pid || !child.stderr || !lease) throw new Error("supervisor did not start");
	lease.on("error", () => {});
	const registered: Rig = { child, lease: lease as Socket, hostPid: undefined, qa };
	rigs.push(registered);
	let stderr = "";
	const messages: Record<string, unknown>[] = [];
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
		if (
			stderr.includes(`senpi rpc host ready on unix://${qa.socket} `) &&
			!messages.some((message) => message.type === "startup-ready")
		)
			messages.push({ type: "startup-ready" });
	});
	// Listening from spawn keeps the exit observed in the same turn as the supervisor's other exit listeners.
	const exitBound = new AbortController();
	const exited = once(child, "exit", { signal: exitBound.signal });
	void exited.catch(() => {});
	child.on("message", (message: unknown) => {
		if (typeof message !== "object" || message === null) return;
		if ("type" in message && message.type === "host" && "pid" in message && typeof message.pid === "number")
			registered.hostPid = message.pid;
		messages.push({ ...message });
	});
	const wait = async (
		type: string,
		after = 0,
		match: (message: Record<string, unknown>) => boolean = () => true,
		timeoutMs = MESSAGE_WAIT_MS,
	): Promise<Record<string, unknown>> => {
		const existing = () => messages.slice(after).find((message) => message.type === type && match(message));
		const found = existing();
		if (found) return found;
		if (child.exitCode !== null || child.signalCode !== null)
			throw new Error(`supervisor exited before ${type}: ${stderr}`);
		return await new Promise((resolve, reject) => {
			const finish = (value?: Record<string, unknown>, error?: Error) => {
				clearTimeout(timer);
				child.off("message", onMessage);
				child.off("exit", onExit);
				child.stderr?.off("data", onMessage);
				if (error) reject(error);
				else if (value) resolve(value);
			};
			const onMessage = () => {
				const value = existing();
				if (value) finish(value);
			};
			const onExit = () => finish(undefined, new Error(`supervisor exited before ${type}: ${stderr}`));
			const timer = setTimeout(() => finish(undefined, new Error(`missing ${type}: ${stderr}`)), timeoutMs);
			child.on("message", onMessage);
			child.once("exit", onExit);
			child.stderr?.on("data", onMessage);
		});
	};
	const host = await wait("host", 0, undefined, READINESS_MS);
	if (typeof host.pid !== "number") throw new Error("missing host pid");
	// #4216/#4242: listen precedes key publication, ownership writes and drain-watch setup.
	await wait("startup-ready", 0, undefined, READINESS_MS);
	if (mode === "honour-term") await wait("host-ready", 0, undefined, READINESS_MS);
	await childIdentityWritten(generation);
	await writeHostRegistration(paths, {
		record: { pid: child.pid, processStartTime: (await readProcessStartTime(child.pid)) ?? null },
		socket: qa.socket,
		instanceId,
		generation: 0,
		launchProfileId: "child-exit-test",
	});
	// senpi#8442: the exit bound belongs to the case, so its timer starts once startup is over, not at spawn.
	const exitTimer = setTimeout(() => exitBound.abort(), MESSAGE_WAIT_MS).unref();
	void exited.finally(() => clearTimeout(exitTimer)).catch(() => {});
	return {
		qa,
		paths,
		generation,
		child,
		exited,
		wait,
		messages,
		hostPid: host.pid,
		stderr: () => stderr,
	};
}

/** A fixture pid still alive is SIGKILLed only after `ps` proves it is still this fixture (no pid reuse). */
function killFixturePid(pid: number | undefined): void {
	if (pid === undefined || !processAlive(pid)) return;
	const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
	if (command.includes(fixture)) process.kill(pid, "SIGKILL");
}

// #4746: release by the lease, never by a recorded pid alone; a fixture that survives it fails the case.
async function releaseRig(r: Rig): Promise<void> {
	const running = r.child.exitCode === null && r.child.signalCode === null;
	const supervisorExit = running ? once(r.child, "exit", { signal: AbortSignal.timeout(10_000) }) : undefined;
	void supervisorExit?.catch(() => {});
	const hostExit = r.hostPid !== undefined && processAlive(r.hostPid) ? await processExitEvent(r.hostPid) : undefined;
	try {
		r.lease.destroy();
		await supervisorExit;
		await hostExit?.wait(10_000, `fixture socket host ${r.hostPid} outlived its lease`);
	} catch (cause) {
		if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill("SIGKILL");
		killFixturePid(r.hostPid);
		throw cause;
	} finally {
		await hostExit?.dispose();
		await removeHostScratch(r.qa);
	}
}

export type RigHandle = Awaited<ReturnType<typeof rig>>;

/** A fresh rig in `mode` for each case of the enclosing describe, started before the case's own timer runs. */
export function rigBeforeEach(mode: string): () => RigHandle {
	let current: RigHandle | undefined;
	beforeEach(async () => {
		current = undefined;
		current = await rig(mode);
	}, RIG_BOUND_MS);
	return () => {
		if (!current) throw new Error(`${mode} rig did not start`);
		return current;
	};
}

/** Releases every rig started since the last call; a fixture process that outlives its release fails the case. */
export async function releaseRigs(): Promise<void> {
	const released = await Promise.allSettled(rigs.splice(0).map(releaseRig));
	const failures = released.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
	if (failures.length > 0) throw new AggregateError(failures, "fixture processes outlived their test");
}
