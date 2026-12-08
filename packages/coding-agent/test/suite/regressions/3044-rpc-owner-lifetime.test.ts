import childProcess, { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { join } from "node:path";
import { mock } from "node:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { readHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { STOP_WAIT_BUDGET_MS } from "../../../src/modes/rpc/host-ensure-stop.ts";
import { type HandoffResult, handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import { childStalledStopMaxMs } from "../../../src/modes/rpc/host-stalled-evidence.ts";
import { startupEnvelope } from "../../../src/modes/rpc/host-startup-policy.ts";
import { DEFAULT_HOST_IDLE_EXIT_MS } from "../../../src/modes/rpc/host-lifecycle-policy.ts";
import {
	type GenerationScratch,
	generationEnv,
	generationScratch,
	HeldAnthropicModel,
	isSupervisorSpawn,
	JsonlPeer,
	openedSessionId,
	supervisorLaunch,
} from "../../helpers/rpc-generation-support.ts";
import { captureStderr } from "../../helpers/fixture-ready.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";
import { EXIT_BOUND_MS, RpcOwnerProcesses } from "../../helpers/rpc-owner-processes.ts";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";

const fixture = join(import.meta.dirname, "../../fixtures/rpc-owner-caller.ts");
const roots: GenerationScratch[] = [];
const processes = new RpcOwnerProcesses();
const peers: JsonlPeer[] = [];
const models: HeldAnthropicModel[] = [];
const CALLER_READINESS_MS = 30_000;
const RPC_WAIT_MS = 20_000;
const OWNER_GRACE_MS = 4_000;
const TEST_MARGIN_MS = EXIT_BOUND_MS;
// Readiness includes arming the native waiter; allGone waits for owners, then supervisors.
const CALLER_BOUND_MS = CALLER_READINESS_MS + EXIT_BOUND_MS;
const ALL_GONE_BOUND_MS = 2 * EXIT_BOUND_MS;
// senpi#8442: the warm-up's caller pays the file's cold start, so its readiness gets twice a case's own deadline.
const WARM_UP_READINESS_MS = 2 * CALLER_READINESS_MS;
const RELEASE_BOUND_MS = STOP_WAIT_BUDGET_MS + 30_000;
const BUN_EXIT_BOUND_MS = EXIT_BOUND_MS + STOP_WAIT_BUDGET_MS;
// #4874: outer deadlines include every sequential bounded wait, then a scheduling margin.
const TEST_TIMEOUT_MS = {
	exit: CALLER_BOUND_MS + 2 * EXIT_BOUND_MS + BUN_EXIT_BOUND_MS + TEST_MARGIN_MS,
	peer: CALLER_BOUND_MS + 2 * RPC_WAIT_MS + EXIT_BOUND_MS + OWNER_GRACE_MS + ALL_GONE_BOUND_MS + TEST_MARGIN_MS,
	turn: CALLER_BOUND_MS + 6 * RPC_WAIT_MS + EXIT_BOUND_MS + OWNER_GRACE_MS + ALL_GONE_BOUND_MS + TEST_MARGIN_MS,
	retained: CALLER_BOUND_MS + 2 * RPC_WAIT_MS + EXIT_BOUND_MS + OWNER_GRACE_MS + TEST_MARGIN_MS,
	reuse:
		3 * CALLER_BOUND_MS + 3 * RPC_WAIT_MS + 2 * EXIT_BOUND_MS + OWNER_GRACE_MS + ALL_GONE_BOUND_MS + TEST_MARGIN_MS,
	// The scratch socket has no competing ensure-lock holder; include the handoff's own hold budget.
	handoff:
		CALLER_BOUND_MS +
		startupEnvelope(childStalledStopMaxMs()).holder +
		2 * RPC_WAIT_MS +
		EXIT_BOUND_MS +
		OWNER_GRACE_MS +
		ALL_GONE_BOUND_MS +
		TEST_MARGIN_MS,
};

async function caller(
	qa: GenerationScratch,
	ownership = "caller",
	failure?: string,
	runtime: "node" | "bun" = "node",
	readinessMs = CALLER_READINESS_MS,
): Promise<ChildProcess> {
	const args = [fixture, qa.socket, qa.agentDir, ownership];
	if (runtime === "bun") args.push("", String(DEFAULT_HOST_IDLE_EXIT_MS));
	const child = spawn(runtime === "bun" ? "bun" : process.execPath, args, {
		cwd: qa.cwd,
		env: { ...hostSpawnEnv(), ...generationEnv(qa), SENPI_RUNTIME: runtime, SENPI_CODING_AGENT_DIR: qa.agentDir },
		stdio: ["ignore", "ignore", "pipe", "ipc"],
	});
	const output = captureStderr(child);
	processes.owner(child);
	// A caller that dies before reporting fails here with its exit status and stderr, not after the whole bound.
	const spawnedAt = performance.now();
	const ready = await processes.callerReport(child, { timeoutMs: readinessMs, output }, runtime !== "bun");
	// senpi#8442: printed on success too, so a passing run shows each fresh caller's readiness against its deadline.
	process.stderr.write(
		`3044-timing caller=${expect.getState().currentTestName ?? "warm-up"} runtime=${runtime} ready=+${Math.round(performance.now() - spawnedAt)}ms deadline=${readinessMs}ms\n`,
	);
	if (failure) {
		expect(ready).toMatchObject({ type: "failure", error: expect.stringContaining(failure) });
		return child;
	}
	expect(ready, JSON.stringify(ready)).toMatchObject({ type: "ready" });
	await rememberHost(qa);
	// Each native waiter is armed before this caller can be exited by the test.
	await processes.ready();
	return child;
}

async function rememberHost(qa: GenerationScratch): Promise<void> {
	const paths = createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
	const registration = await readHostRegistration(paths);
	if (!registration) throw new Error("no supervisor registration");
	processes.remember(registration.record.pid);
	const record = JSON.parse(await readFile(generationPaths(paths, registration.instanceId).childPidFile, "utf8"));
	expect(record.pid).toBeTypeOf("number");
	processes.remember(record.pid);
}

async function release(primaryFailure?: { message?: string }): Promise<void> {
	for (const peer of peers.splice(0)) peer.destroy();
	for (const model of models.splice(0)) {
		model.release();
		await model.close();
	}
	try {
		await processes.cleanup(primaryFailure);
	} finally {
		for (const qa of roots.splice(0)) await rm(qa.root, { recursive: true, force: true });
	}
}

afterEach(({ task }) => release(task.result?.errors?.[0]), RELEASE_BOUND_MS);

async function exitOwner(owner: ChildProcess, signal?: "SIGKILL"): Promise<void> {
	const exited = once(owner, "exit", { signal: AbortSignal.timeout(EXIT_BOUND_MS) });
	if (signal) owner.kill(signal);
	else owner.send("exit");
	await exited;
}

async function peer(qa: GenerationScratch, observe = false): Promise<JsonlPeer> {
	const result = await JsonlPeer.connect(qa.socket);
	peers.push(result);
	expect(await result.request({ id: "info", type: "get_protocol_info", observe }, RPC_WAIT_MS)).toMatchObject({
		success: true,
	});
	return result;
}

// Here elapsed time IS the assertion: a lifetime must survive the short owner-death exit window.
async function survivesOwnerGrace(connection: JsonlPeer): Promise<void> {
	await expect(connection.waitForClose(OWNER_GRACE_MS)).rejects.toThrow("connection stayed open");
	expect(
		await connection.request({ id: "still-serving", type: "get_protocol_info", observe: true }, RPC_WAIT_MS),
	).toMatchObject({ success: true });
}

// #3044: the real detached supervisor and real in-process host must not wait out the 15-minute idle policy.
// POSIX process-table assertions follow the existing supervised lifecycle harness.
describe.skipIf(process.platform === "win32")("RPC owner lifetime", () => {
	// senpi#8442: a file's first caller paid the cold start of the caller fixture, its supervisor and its host (module
	// graph, source compile cache, OS file cache) inside its 30 s readiness deadline, and a slow runner crossed it.
	// One owned lifetime runs here first, under its own bound, so each case's own fresh caller starts warm.
	beforeAll(
		async () => {
			const qa = generationScratch("warm");
			roots.push(qa);
			let failure: Error | undefined;
			try {
				await exitOwner(await caller(qa, "caller", undefined, "node", WARM_UP_READINESS_MS));
				await processes.allGone();
			} catch (error) {
				failure = error instanceof Error ? error : new Error(String(error));
				throw error;
			} finally {
				await release(failure);
			}
		},
		WARM_UP_READINESS_MS + EXIT_BOUND_MS + ALL_GONE_BOUND_MS + RELEASE_BOUND_MS,
	);

	// #3289: a startup failure must remain visible even when PID identity changed before cleanup.
	it.each([false, true])("preserves startup failure during changed-process cleanup (failed=%s)", async (failed) => {
		const tracked = new RpcOwnerProcesses();
		tracked.remember(process.pid);
		const primary = new Error("spawned RPC socket host did not answer get_protocol_info within 10000ms");
		const command = mock.method(childProcess, "execFileSync", () => "changed process");
		syncBuiltinESMExports();
		const signal = vi.spyOn(process, "kill").mockImplementation((_pid, value) => {
			if (value !== 0) throw new Error("must not signal a changed process");
			return true;
		});
		try {
			const startup = async () => {
				try {
					if (failed) throw primary;
				} finally {
					await tracked.cleanup(failed ? primary : undefined);
				}
			};
			if (failed)
				await expect(startup()).rejects.toMatchObject({
					message: primary.message,
					cause: primary,
					errors: [primary, expect.objectContaining({ message: `refusing changed process ${process.pid}` })],
				});
			else await expect(startup()).rejects.toThrow(`refusing changed process ${process.pid}`);
			expect(signal.mock.calls.every(([, value]) => value === 0)).toBe(true);
		} finally {
			signal.mockRestore();
			command.mock.restore();
			syncBuiltinESMExports();
		}
	});

	// #4845: Bun's inherited owner pipe can stay silent after SIGKILL; it must not disable death detection.
	// Its fallback observation precedes the existing child-reap budget (#3054); idle exit must outlive both.
	it.each([
		{ runtime: "node", exit: "normal", bound: EXIT_BOUND_MS },
		{ runtime: "node", exit: "SIGKILL", bound: EXIT_BOUND_MS },
		{ runtime: "bun", exit: "SIGKILL", bound: BUN_EXIT_BOUND_MS },
	] as const)(
		"exits within the bound after $runtime owner $exit exit",
		async ({ runtime, exit, bound }) => {
			const qa = generationScratch("owner");
			roots.push(qa);
			const owner = await caller(qa, "caller", undefined, runtime);
			const exited = once(owner, "exit", { signal: AbortSignal.timeout(EXIT_BOUND_MS) });
			if (exit === "normal") owner.send("exit");
			else owner.kill("SIGKILL");
			await exited;
			await processes.allGone(bound);
		},
		TEST_TIMEOUT_MS.exit,
	);

	it(
		"keeps serving a second peer until it disconnects",
		async () => {
			const qa = generationScratch("peer");
			roots.push(qa);
			const owner = await caller(qa);
			const attached = await peer(qa);
			await exitOwner(owner);
			await survivesOwnerGrace(attached);
			attached.destroy();
			await processes.allGone();
		},
		TEST_TIMEOUT_MS.peer,
	);

	it(
		"finishes a disconnected in-flight turn before ownerless exit",
		async () => {
			const qa = generationScratch("turn");
			roots.push(qa);
			const model = await HeldAnthropicModel.start();
			models.push(model);
			writeRpcModelsJson(qa.agentDir, model.origin);
			const owner = await caller(qa);
			const observer = await peer(qa, true);
			const attached = await peer(qa);
			const opened = await attached.request(
				{ id: "open", type: "open_session", cwd: qa.cwd, retainOnDisconnect: true },
				RPC_WAIT_MS,
			);
			const sessionId = openedSessionId(opened);
			const data = opened.data;
			if (typeof data !== "object" || data === null) throw new Error("missing open data");
			const state: unknown = Reflect.get(data, "state");
			if (typeof state !== "object" || state === null) throw new Error("missing session state");
			const sessionFile: unknown = Reflect.get(state, "sessionFile");
			if (typeof sessionFile !== "string") throw new Error("missing persisted session file");
			const started = attached.waitFor(
				(event) => event.type === "agent_start" && event.sessionId === sessionId,
				RPC_WAIT_MS,
			);
			await attached.request({ id: "prompt", type: "prompt", sessionId, message: "hold the turn" }, RPC_WAIT_MS);
			await started;
			attached.destroy();
			await exitOwner(owner, "SIGKILL");
			await survivesOwnerGrace(observer);
			model.release();
			await processes.allGone();
			const entries: unknown[] = (await readFile(sessionFile, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(entries).toContainEqual(
				expect.objectContaining({
					message: expect.objectContaining({
						role: "assistant",
						stopReason: "stop",
						content: expect.arrayContaining([
							expect.objectContaining({ type: "text", text: "held turn complete" }),
						]),
					}),
				}),
			);
		},
		TEST_TIMEOUT_MS.turn,
	);

	it.each(["unowned", "live"] as const)(
		"does not exit early when %s",
		async (mode) => {
			const qa = generationScratch(mode);
			roots.push(qa);
			const owner = await caller(qa, mode === "unowned" ? "none" : "caller");
			const observer = await peer(qa, true);
			if (mode === "unowned") await exitOwner(owner);
			else {
				const reused = once(owner, "message", { signal: AbortSignal.timeout(EXIT_BOUND_MS) });
				owner.send("reuse");
				expect((await reused)[0]).toEqual({ type: "reused", reused: true });
			}
			await survivesOwnerGrace(observer);
		},
		TEST_TIMEOUT_MS.retained,
	);

	it(
		"refuses a different live owner and lets a new caller replace a dead one on reuse",
		async () => {
			const qa = generationScratch("reuse");
			roots.push(qa);
			const owner = await caller(qa);
			const attached = await peer(qa);
			await caller(qa, "caller", "owner is still alive");
			await exitOwner(owner);
			const replacement = await caller(qa);
			attached.destroy();
			const observer = await peer(qa, true);
			await survivesOwnerGrace(observer);
			await exitOwner(replacement, "SIGKILL");
			await processes.allGone();
		},
		TEST_TIMEOUT_MS.reuse,
	);

	it(
		"inherits the owner through a foreign generation handoff",
		async () => {
			const qa = generationScratch("handoff");
			roots.push(qa);
			const owner = await caller(qa);
			const original = childProcess.spawn;
			const observed = mock.method(
				childProcess,
				"spawn",
				(command: string, args: readonly string[], options: SpawnOptions) => {
					if (!isSupervisorSpawn(args)) return original(command, args, options);
					const stdio = Array.isArray(options.stdio) ? [...options.stdio] : [];
					stdio[1] = "pipe";
					const child = original(command, args, { ...options, stdio });
					if (child.pid === undefined || !(child.stdout instanceof Socket))
						throw new Error("missing successor pipe");
					processes.successor(child, child.stdout);
					return child;
				},
			);
			syncBuiltinESMExports();
			let result: HandoffResult;
			try {
				result = await handoffHost({
					socket: qa.socket,
					agentDir: qa.agentDir,
					env: generationEnv(qa),
					_test: { launch: supervisorLaunch },
				});
			} finally {
				observed.mock.restore();
				syncBuiltinESMExports();
			}
			expect(result.action).toBe("handoff");
			await rememberHost(qa);
			const observer = await peer(qa, true);
			await survivesOwnerGrace(observer);
			await exitOwner(owner);
			await processes.allGone();
		},
		TEST_TIMEOUT_MS.handoff,
	);
});
