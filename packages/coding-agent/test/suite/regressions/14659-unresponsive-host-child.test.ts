// oh-my-openagent#14659: a host child that stops answering new connections while its process (and the turns it holds)
// keeps running. Its supervisor must say so instead of holding every new client silent, refuse new work with a typed
// error, and let an ensure hand the socket to a successor without ending the child.
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HostAdmission } from "../../../src/modes/rpc/host-admission.ts";
import {
	CHILD_PROBE_MISSES,
	CHILD_PROBE_MS_ENV,
	type ChildHealthClock,
	ChildHealthWatch,
	type ChildProbe,
	probeChildEndpoint,
} from "../../../src/modes/rpc/host-child-health.ts";
import { ClientOccupancy } from "../../../src/modes/rpc/host-client-occupancy.ts";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { readHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { createPublicProxy, listen } from "../../../src/modes/rpc/host-lifecycle-proxy.ts";
import { observeProtocolInfo } from "../../../src/modes/rpc/host-probe.ts";
import { readHostStatus } from "../../../src/modes/rpc/host-status.ts";
import { attachJsonlLineReader } from "../../../src/modes/rpc/jsonl.ts";
import {
	GENERATION_HOST_ARGS,
	type GenerationScratch,
	generationEnv,
	generationScratch,
	JsonlPeer,
	openedSessionId,
	processAlive,
	reapProcessesUnder,
	supervisorLaunch,
} from "../../helpers/rpc-generation-support.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";

/** Timers fire only when the test advances time; each fired timer's async work settles before the next one. */
class VirtualClock implements ChildHealthClock {
	private at = 0;
	private timers: { at: number; run: () => void }[] = [];

	now = (): number => this.at;

	setTimer = (run: () => void, ms: number): { cancel(): void } => {
		const timer = { at: this.at + ms, run };
		this.timers.push(timer);
		return {
			cancel: () => {
				this.timers = this.timers.filter((pending) => pending !== timer);
			},
		};
	};

	async advance(ms: number): Promise<void> {
		const target = this.at + ms;
		for (;;) {
			const due = this.timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
			if (due === undefined) break;
			this.timers.splice(this.timers.indexOf(due), 1);
			this.at = due.at;
			due.run();
			await settled();
		}
		this.at = target;
	}
}

/** Lets promise chains and socket callbacks started by a fired timer run to completion. */
async function settled(): Promise<void> {
	for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const INTERVAL_MS = 1_000;
const INFO = { protocolVersion: 1, serverVersion: "child", capabilities: ["generation_handoff"], instanceId: "child" };

function watchWith(probe: ChildProbe, clock: VirtualClock, admission: HostAdmission): ChildHealthWatch {
	const watch = new ChildHealthWatch({
		probe,
		clock,
		intervalMs: INTERVAL_MS,
		onAnswer: (info) => admission.observe(info),
		onUnresponsive: (state) => admission.markUnresponsive(state),
		onAnswering: () => admission.markAnswering(),
	});
	watch.start();
	return watch;
}

describe("the supervisor's child health watch (#14659)", () => {
	it("calls a child unresponsive only after consecutive missed probes, at a bounded time, and recovers on one answer", async () => {
		const clock = new VirtualClock();
		const admission = new HostAdmission({ ...INFO, capabilities: [] });
		let answering = true;
		// Targeted fault: a wedged child never settles the probe; only the deadline ends it.
		const probe: ChildProbe = () => (answering ? Promise.resolve(INFO) : new Promise(() => {}));
		const watch = watchWith(probe, clock, admission);
		await clock.advance(INTERVAL_MS);
		expect(admission.protocol()).toMatchObject({ lifecycle: "ready", capabilities: ["generation_handoff"] });

		answering = false;
		// Each miss costs one interval to start and one deadline to expire.
		await clock.advance(2 * INTERVAL_MS * CHILD_PROBE_MISSES - 1);
		expect(admission.unresponsive).toBeUndefined();
		await clock.advance(1);
		expect(admission.unresponsive).toEqual({ since: clock.now(), lastAnsweredAt: INTERVAL_MS });
		expect(admission.acceptsHop).toBe(false);
		expect(admission.protocol()).toMatchObject({
			lifecycle: "unresponsive",
			capabilities: ["generation_handoff"],
			unresponsive: {
				since: new Date(clock.now()).toISOString(),
				last_answered_at: new Date(INTERVAL_MS).toISOString(),
			},
		});

		answering = true;
		await clock.advance(INTERVAL_MS);
		expect(admission.unresponsive).toBeUndefined();
		expect(admission.protocol()).toMatchObject({ lifecycle: "ready" });
		watch.stop();
	});

	it("does not count an isolated miss on a loaded child", async () => {
		const clock = new VirtualClock();
		const admission = new HostAdmission(INFO);
		let probes = 0;
		const probe: ChildProbe = () =>
			++probes % CHILD_PROBE_MISSES === 0 ? Promise.resolve(INFO) : new Promise(() => {});
		const watch = watchWith(probe, clock, admission);
		await clock.advance(20 * INTERVAL_MS);
		expect(probes).toBeGreaterThan(CHILD_PROBE_MISSES);
		expect(admission.unresponsive).toBeUndefined();
		watch.stop();
	});
});

const cleanups: Array<() => Promise<void>> = [];
const IDLE_EXIT_MS = 600_000;
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 60_000);

/** A supervisor's public proxy in front of a keyed child that accepts every hop and never answers it. */
async function wedgedChildProxy() {
	const dir = await mkdtemp(join(tmpdir(), "wedge-"));
	const internalPath = join(dir, "i.sock");
	const publicPath = join(dir, "p.sock");
	const hops: Socket[] = [];
	const child = createServer((peer) => hops.push(peer));
	await listen(child, internalPath);
	const internalKey = Buffer.alloc(32, 9);
	const clients = new ClientOccupancy(() => {});
	const admission = new HostAdmission(INFO);
	const server = createPublicProxy({
		internalSocket: internalPath,
		internalKey,
		clients,
		admission,
		onDetach: () => {},
	});
	await listen(server, publicPath);
	cleanups.push(async () => {
		clients.destroyAll();
		for (const hop of hops) hop.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await new Promise<void>((resolve) => child.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	});
	return { admission, hops, publicPath, probe: probeChildEndpoint({ internalSocket: internalPath, internalKey }) };
}

async function publicClient(publicPath: string) {
	const socket = createConnection(publicPath);
	const replies: Record<string, unknown>[] = [];
	attachJsonlLineReader(socket, (line) => {
		replies.push(JSON.parse(line));
		socket.emit("reply");
	});
	await once(socket, "connect");
	cleanups.push(async () => {
		socket.destroy();
	});
	const ask = async (request: Record<string, unknown>) => {
		socket.write(`${JSON.stringify(request)}\n`);
		const signal = AbortSignal.timeout(5_000);
		while (!replies.some((reply) => reply.id === request.id)) await once(socket, "reply", { signal });
		return replies.find((reply) => reply.id === request.id);
	};
	return { ask };
}

describe("a public proxy in front of a child that stopped answering (#14659)", () => {
	it("answers clients itself once the watch calls the child unresponsive, and stops hopping new ones to it", async () => {
		const { admission, hops, publicPath, probe } = await wedgedChildProxy();
		const clock = new VirtualClock();
		const watch = watchWith(probe, clock, admission);
		cleanups.push(async () => watch.stop());
		// Accepted before the verdict: its hop handshake hangs on the wedged child.
		const early = await publicClient(publicPath);
		const pending = early.ask({ id: "early-open", type: "open_session", cwd: "/" });
		await clock.advance(2 * INTERVAL_MS * CHILD_PROBE_MISSES);
		expect(admission.unresponsive).toBeDefined();
		expect(await pending).toMatchObject({ success: false, errorCode: "host_unresponsive" });

		const hopsBefore = hops.length;
		const late = await publicClient(publicPath);
		expect(await late.ask({ id: "info", type: "get_protocol_info" })).toMatchObject({
			success: true,
			data: { lifecycle: "unresponsive", instanceId: "child", unresponsive: { since: expect.any(String) } },
		});
		expect(await late.ask({ id: "warm", type: "warm" })).toMatchObject({
			success: false,
			errorCode: "host_unresponsive",
			errorData: { instanceId: "child" },
		});
		expect(hops.length).toBe(hopsBefore);
	});
});

async function untilUnresponsive(socket: string, budgetMs: number) {
	const deadline = Date.now() + budgetMs;
	while (Date.now() < deadline) {
		const info = await observeProtocolInfo(socket, 1_000);
		if (info?.lifecycle === "unresponsive") return info;
	}
	return undefined;
}

describe.skipIf(process.platform === "win32")("an ensured host whose child stops answering (#14659)", () => {
	let qa: GenerationScratch;
	let ensureOptions: Parameters<typeof ensureHost>[0];
	let wedged: { instanceId: string; supervisor: number; child: number };
	const held: JsonlPeer[] = [];
	const savedKeyRoot = process.env.SENPI_RPC_KEY_ROOT;

	beforeAll(async () => {
		qa = generationScratch("wedge");
		// The probes below prove the host from the agent dir it publishes its key under.
		process.env.SENPI_RPC_KEY_ROOT = qa.agentDir;
		writeRpcModelsJson(qa.agentDir, "http://127.0.0.1:1");
		ensureOptions = {
			socket: qa.socket,
			agentDir: qa.agentDir,
			hostArgs: [...GENERATION_HOST_ARGS, "--session-runtime", "in-process"],
			env: { ...generationEnv(qa), [CHILD_PROBE_MS_ENV]: "100" },
			policy: { idleExitMs: IDLE_EXIT_MS },
			_test: { readinessTimeoutMs: 60_000, launch: supervisorLaunch },
		};
		(await ensureHost(ensureOptions)).release();
		const paths = createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
		const registration = await readHostRegistration(paths);
		if (!registration) throw new Error("no registration");
		const childRecord = await readFile(generationPaths(paths, registration.instanceId).childPidFile, "utf8");
		wedged = {
			instanceId: registration.instanceId,
			supervisor: registration.record.pid,
			child: JSON.parse(childRecord).pid,
		};
		const holder = await JsonlPeer.connect(qa.socket);
		held.push(holder);
		openedSessionId(
			await holder.request({ id: "open", type: "open_session", cwd: qa.cwd, retain_on_disconnect: true }),
		);
		// Targeted fault: the stopped child still accepts on its socket (the kernel does) and never answers.
		process.kill(wedged.child, "SIGSTOP");
	}, 90_000);

	afterAll(async () => {
		if (wedged !== undefined && processAlive(wedged.child)) process.kill(wedged.child, "SIGCONT");
		for (const peer of held) peer.destroy();
		if (savedKeyRoot === undefined) delete process.env.SENPI_RPC_KEY_ROOT;
		else process.env.SENPI_RPC_KEY_ROOT = savedKeyRoot;
		await reapProcessesUnder(qa.root);
		await rm(qa.root, { recursive: true, force: true });
	}, 60_000);

	it("is reported unresponsive and refuses new work with a typed error", async () => {
		expect(await untilUnresponsive(qa.socket, 10_000)).toMatchObject({
			lifecycle: "unresponsive",
			instanceId: wedged.instanceId,
		});
		const status = await readHostStatus({ socket: qa.socket, agentDir: qa.agentDir }, { timeoutMs: 2_000 });
		expect(status).toMatchObject({ reachable: true, lifecycle: "unresponsive", pid: wedged.supervisor });
		expect(status.unresponsive?.since).toEqual(expect.any(String));
		const late = await JsonlPeer.connect(qa.socket);
		held.push(late);
		expect(await late.request({ id: "late-open", type: "open_session", cwd: qa.cwd }, 5_000)).toMatchObject({
			success: false,
			errorCode: "host_unresponsive",
		});
	});

	it("is replaced by an ensure without ending the child or the turns it holds", async () => {
		const replaced = await ensureHost(ensureOptions);
		replaced.release();
		expect(replaced.reused).toBe(false);
		const successor = await observeProtocolInfo(qa.socket, 5_000);
		expect(successor).toMatchObject({ lifecycle: "ready" });
		expect(successor?.instanceId).not.toBe(wedged.instanceId);
		expect(processAlive(wedged.child)).toBe(true);
		expect(processAlive(wedged.supervisor)).toBe(true);
	});
});
