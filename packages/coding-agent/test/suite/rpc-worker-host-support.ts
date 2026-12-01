import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { SESSION_WORKER_LIMITS } from "../../src/modes/rpc/session-worker-protocol.ts";
import { STARTUP_PHASE_ALLOWANCE_MS } from "../../src/modes/rpc/host-startup-policy.ts";
import { CHILD_STOP_TIMEOUT_MS } from "../../src/modes/rpc/host-stop-intent.ts";
import { endpoint, RPC_RESPONSE_TIMEOUT_MS, type WorkerHostRecord } from "./rpc-host-endpoint.ts";

export type { WorkerHostRecord };

export const HOST_READY_TIMEOUT_MS = STARTUP_PHASE_ALLOWANCE_MS.opaque_host;
// Wait for the existing worker opening decision and delivery of its response.
// Host cold loading has its own readiness exchange, outside this response clock.
export const WORKER_OPEN_TIMEOUT_MS = SESSION_WORKER_LIMITS.openMs + RPC_RESPONSE_TIMEOUT_MS;

// Keep native-entry rescue live when a registry test controls the host request clock.
const fifoSetTimeout = setTimeout;
const fifoClearTimeout = clearTimeout;

export async function waitForFifoReader(path: string) {
	const opening = open(path, "w");
	let expired = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			opening,
			new Promise<never>((_resolve, reject) => {
				timer = fifoSetTimeout(() => {
					expired = true;
					reject(new Error("FIFO reader entry deadline"));
				}, 35_000);
			}),
		]);
	} catch (cause) {
		if (expired) {
			// Opening both ends releases our pending writer-open even when the tested host failed before entering.
			const rescue = await open(path, "r+");
			await (await opening).close();
			await rescue.close();
		}
		throw cause;
	} finally {
		if (timer) fifoClearTimeout(timer);
	}
}

/** `cli-default` omits `--session-runtime`, so the host picks the runtime its listener implies. */
type HostSessionRuntime = "in-process" | "worker" | "cli-default";

export async function startWorkerHost(
	extensionSource?: string,
	options: {
		socket?: boolean;
		node?: boolean;
		preload?: string;
		sessionRuntime?: HostSessionRuntime;
		/**
		 * Stdio hosts always answer `get_protocol_info` under the host-startup allowance before a test's request clock
		 * starts (senpi#7075); true also gives `open_session` the worker-open allowance, false skips the exchange.
		 */
		waitForReady?: boolean;
		/** Extra host environment, e.g. a rollout flag the host reads at startup. */
		env?: Readonly<Record<string, string>>;
	} = {},
) {
	// Worker by default: every rpc-worker-* suite asserts worker-isolate behavior, and a
	// socket host otherwise defaults to the in-process runtime.
	const sessionRuntime: HostSessionRuntime = options.sessionRuntime ?? "worker";
	const scratch = await mkdtemp(join(tmpdir(), "senpi-worker-test-"));
	const cwd = join(scratch, "cwd");
	const agentDir = join(scratch, "agent");
	await mkdir(cwd);
	// The host refuses a key root writable by group or others (rpc-public-key.ts), so the fixture owns its mode
	// instead of inheriting the machine's umask: under umask 002 a plain mkdir yields 0775 and no host listens.
	await mkdir(agentDir, { mode: 0o700 });
	const extension = join(scratch, "gates.mjs");
	if (extensionSource) await writeFile(extension, extensionSource);
	const preload = join(scratch, "observe-transport.mjs");
	if (options.preload) await writeFile(preload, options.preload);
	const bin = join(scratch, "bin");
	await mkdir(bin);
	const bun = options.node ? undefined : process.env.SENPI_RPC_TEST_BUN;
	if (bun) await symlink(bun, join(bin, "bun"));
	await symlink(process.execPath, join(bin, "node"));
	const socketPath = join(scratch, "rpc.sock");
	const binary = options.node ? undefined : process.env.SENPI_RPC_TEST_BINARY;
	const useNode = binary === undefined && bun === undefined;
	// cli.ts intentionally spawns an isolated child for --import. Observed
	// fixtures own the real host PID by entering the same production cli-main.
	const nodeEntry = options.preload ? "dist/cli-main.js" : "dist/cli.js";
	const child = spawn(
		binary ?? join(bin, bun ? "bun" : "node"),
		[
			...(options.preload ? ["--import", preload] : []),
			...(binary ? [] : [resolve(useNode ? nodeEntry : "src/cli.ts")]),
			"--mode",
			"rpc",
			"--multi-session",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
			...(options.socket ? ["--listen", `unix://${socketPath}`] : []),
			...(sessionRuntime === "cli-default" ? [] : ["--session-runtime", sessionRuntime]),
			...(extensionSource ? ["--extension", extension] : []),
		],
		{
			cwd,
			env: {
				PATH: `${bin}:/usr/bin:/bin`,
				HOME: scratch,
				TMPDIR: scratch,
				SENPI_CODING_AGENT_DIR: agentDir,
				SENPI_OFFLINE: "1",
				SENPI_RPC_CLOSE_GRACE_MS: "100",
				...(useNode ? { SENPI_RUNTIME: "node" } : {}),
				...options.env,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	const exited = once(child, "exit");
	if (options.preload) {
		child.once("exit", (code, signal) =>
			process.stderr.write(`PRESSURE_CHILD_EXIT ${JSON.stringify({ pid: child.pid, code, signal })}\n`),
		);
		child.once("close", () => process.stderr.write(`PRESSURE_CHILD_CLOSE ${child.pid}\n`));
	}
	let stderr = "";
	let listening: (() => void) | undefined;
	const ready = new Promise<void>((resolveReady) => {
		listening = resolveReady;
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr = (stderr + chunk.toString()).slice(-16000);
		if (stderr.includes("senpi rpc listening on")) listening?.();
	});
	const openTimeoutMs = options.waitForReady ? WORKER_OPEN_TIMEOUT_MS : RPC_RESPONSE_TIMEOUT_MS;
	const stdio = endpoint(child.stdout, child.stdin, () => stderr, openTimeoutMs);
	const connections: Array<{ dispose(): void }> = [];
	const dispose = async () => {
		if (options.preload)
			process.stderr.write(
				`PRESSURE_DISPOSE ${JSON.stringify({ pid: child.pid, exitCode: child.exitCode, stdout: child.stdout.readableFlowing, stderr: child.stderr.readableFlowing })}\n`,
			);
		for (const connection of connections) connection.dispose();
		// The supervisor's own stop window (senpi#6319): a host gets CHILD_STOP_TIMEOUT_MS from SIGTERM to SIGKILL, as in
		// production, so a slow exit ends as this reported kill well inside vitest's 10 s hook budget, not as a hook timeout.
		child.kill("SIGTERM");
		if (!(await settlesWithin(exited, CHILD_STOP_TIMEOUT_MS))) {
			process.stderr.write(
				`test host ${child.pid} did not exit within ${CHILD_STOP_TIMEOUT_MS} ms of SIGTERM; sending SIGKILL. Host stderr tail:\n${stderr.slice(-2_000)}\n`,
			);
			child.kill("SIGKILL");
			await exited;
		}
		stdio.dispose();
		// `exit` does not wait for the pipes: a grandchild may still hold them, so close this end before the scratch goes.
		child.stdin.destroy();
		child.stdout.destroy();
		child.stderr.destroy();
		if (options.preload) process.stderr.write(`PRESSURE_REMOVE ${scratch}\n`);
		await rm(scratch, { recursive: true, force: true });
		if (options.preload) process.stderr.write(`PRESSURE_REMOVED ${scratch}\n`);
	};
	if (options.socket || options.waitForReady !== false) {
		try {
			if (options.socket) {
				// Exit-aware readiness (senpi#7141's contract): the host's own listening line or its exit settles the wait, and
				// vitest's testTimeout is the outer bound. A host that dies at boot fails at once with its stderr.
				await Promise.race([
					ready,
					exited.then(([code, signal]) => {
						throw new Error(`Host exited (${code ?? signal}) before listening: ${stderr}`);
					}),
				]);
			} else {
				const started = await stdio.request({ type: "get_protocol_info" }, HOST_READY_TIMEOUT_MS);
				if (!started.success) throw new Error(`Host readiness failed: ${started.error ?? stderr}`);
			}
		} catch (cause) {
			await dispose();
			throw cause;
		}
	}
	return {
		...stdio,
		cwd,
		scratch,
		agentDir,
		child,
		dispose,
		socketPath,
		/** Host stderr seen so far; the runtime-gate cases assert on what the host warned. */
		stderrText: () => stderr,
		async connect() {
			const socket = createConnection(socketPath);
			const wire = endpoint(socket, socket, () => stderr, openTimeoutMs);
			connections.push({
				dispose: () => {
					wire.dispose();
					socket.destroy();
				},
			});
			await once(socket, "connect", { signal: AbortSignal.timeout(10_000) });
			return wire;
		},
	};
}

/** Whether `work` settles within `ms`; the timer never outlives the wait. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<false>((resolveExpired) => {
		timer = setTimeout(() => resolveExpired(false), ms);
	});
	try {
		return await Promise.race([work.then(() => true as const), expired]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Socket host booted with NO `--session-runtime`, so it pins the DEFAULT runtime a
 * `--listen` host selects: every session runs IN the host process (no worker isolate,
 * no worker cap). Pass `sessionRuntime` to `startWorkerHost` to pin one explicitly.
 */
export function startInProcessHost(extensionSource?: string, env?: Readonly<Record<string, string>>) {
	return startWorkerHost(extensionSource, { socket: true, sessionRuntime: "cli-default", ...(env && { env }) });
}
