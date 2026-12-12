import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CHILD_PROBE_MS_ENV } from "../../src/modes/rpc/host-child-health.ts";
import { ensureHost } from "../../src/modes/rpc/host-ensure.ts";
import { attachJsonlLineReader } from "../../src/modes/rpc/jsonl.ts";
import {
	GENERATION_HOST_ARGS,
	generationEnv,
	generationScratch,
	reapProcessesUnder,
	supervisorLaunch,
} from "../helpers/rpc-generation-support.ts";
import { hermeticProviderEnv, MOCK_MODEL, MOCK_PROVIDER, writeRpcModelsJson } from "../helpers/rpc-hermetic.ts";
import { hostChildOf, openedSince, unixSockets } from "../helpers/rpc-host-socket-count.ts";
import { hostSpawnEnv } from "../helpers/rpc-host-spawn-env.ts";
import { waitForStderr } from "../helpers/rpc-socket-host-support.ts";
import { reapSpawnedHosts } from "../helpers/spawned-host-reaper.ts";

/**
 * oh-my-openagent#14725: what a host does with a peer's FIN, on both paths a public client reaches it by: a bare host
 * (the public key filter in the host itself) and a supervised one (the supervisor's proxy, then the sealed hop to the
 * host child). Every peer is half-open, so it stays connected after its own FIN and only the host can end the
 * connection: the host answers what the peer asked before its FIN, then ends, and releases the socket while the peer
 * still holds its end. Each path starts one host for its cases.
 */
type Wire = Record<string, unknown>;
type Path = "bare" | "supervised";
const PEERS = 10;

interface Host {
	readonly socket: string;
	readonly sessionDir: string;
	readonly cwd: string;
	/**
	 * Every process that holds a socket per public connection, with the sockets it held before any test connection and
	 * how many it re-opens on its own (the supervisor's spare engine hop, one socket on each side).
	 */
	readonly processes: ReadonlyArray<{
		readonly pid: number;
		readonly baseline: ReadonlySet<string>;
		readonly kept: number;
	}>;
}

async function bareHost(root: string): Promise<Host> {
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	const cwd = join(root, "work");
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeRpcModelsJson(agentDir, "http://127.0.0.1:9");
	const socket = join(root, "rpc.sock");
	const cli = join(import.meta.dirname, "..", "..", "src", "cli.ts");
	const child = spawn(
		process.execPath,
		[cli, "--mode", "rpc", "--listen", `unix://${socket}`, "--provider", MOCK_PROVIDER, "--model", MOCK_MODEL],
		{
			cwd,
			env: {
				...hostSpawnEnv(),
				...hermeticProviderEnv(),
				PI_OFFLINE: "1",
				PI_TELEMETRY: "0",
				SENPI_RUNTIME: "node",
				SENPI_CODING_AGENT_DIR: agentDir,
				SENPI_CODING_AGENT_SESSION_DIR: sessionDir,
			},
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	await waitForStderr(child, "senpi rpc listening on");
	const pid = child.pid ?? 0;
	return { socket, sessionDir, cwd, processes: [{ pid, baseline: unixSockets(pid), kept: 0 }] };
}

async function supervisedHost(qa: ReturnType<typeof generationScratch>): Promise<Host> {
	writeRpcModelsJson(qa.agentDir, "http://127.0.0.1:9");
	const ensured = await ensureHost({
		socket: qa.socket,
		agentDir: qa.agentDir,
		hostArgs: [...GENERATION_HOST_ARGS],
		// The supervisor's child probe opens a fresh connection to the child every interval; one open while a count is
		// read shifts that count by one (senpi#7897). Pushed past the case, every count moves only with the test's peers.
		env: { ...generationEnv(qa), [CHILD_PROBE_MS_ENV]: "600000" },
		policy: { idleExitMs: 600_000 },
		_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000 },
	});
	const supervisor = ensured.pid;
	const child = hostChildOf(supervisor);
	ensured.release();
	// The ensure's readiness connection may still be open here; it is in the baseline and closes on its own.
	return {
		socket: qa.socket,
		sessionDir: qa.sessionDir,
		cwd: qa.cwd,
		processes: [
			{ pid: supervisor, baseline: unixSockets(supervisor), kept: 1 },
			{ pid: child, baseline: unixSockets(child), kept: 1 },
		],
	};
}

interface StartedHost {
	readonly host: Host;
	readonly teardown: () => Promise<void>;
}

/** Starts a host on `path`; its teardown reaps every process under its scratch root and removes it. */
async function startHost(path: Path): Promise<StartedHost> {
	if (path === "bare") {
		const root = mkdtempSync(join(tmpdir(), "senpi-peer-fin-bare-"));
		const teardown = async () => {
			await reapSpawnedHosts({ roots: [root] });
			await rm(root, { recursive: true, force: true });
		};
		try {
			return { host: await bareHost(root), teardown };
		} catch (cause) {
			await teardown();
			throw cause;
		}
	}
	const qa = generationScratch("peer-fin");
	const teardown = async () => {
		await reapProcessesUnder(qa.root);
		await rm(qa.root, { recursive: true, force: true });
	};
	try {
		return { host: await supervisedHost(qa), teardown };
	} catch (cause) {
		await teardown();
		throw cause;
	}
}

/** The host with every process's socket baseline taken now, before a case's peers connect. */
const baselinedNow = (host: Host): Host => ({
	...host,
	processes: host.processes.map((held) => ({ ...held, baseline: unixSockets(held.pid) })),
});

/** A half-open peer: writes `input`, sends its FIN, and resolves with every record it read once the host ends. */
async function finPeer(path: string, input: string, peers: Socket[]): Promise<Wire[]> {
	const socket = createConnection({ path, allowHalfOpen: true });
	peers.push(socket);
	socket.on("error", () => {});
	const records: Wire[] = [];
	attachJsonlLineReader(socket, (line) => records.push(JSON.parse(line) as Wire));
	await once(socket, "connect");
	// No deadline of its own: the host bounds its wait after a FIN, and the test timeout bounds the case.
	const ended = once(socket, "end");
	socket.end(input);
	await ended;
	return records;
}

const response = (records: Wire[], id: string) =>
	records.find((record) => record.type === "response" && record.id === id);

/** Each process's socket count once it settled; peers still hold their ends while it is read. */
const released = (host: Host) => Promise.all(host.processes.map(({ pid, baseline }) => settledAt(pid, baseline, 20_000)));
const baselines = (host: Host) => host.processes.map(({ baseline }) => baseline);
/** Each process's unexplained sockets opened since its baseline; peers still hold their ends while it is read. */
const released = (host: Host) =>
	Promise.all(host.processes.map(({ pid, baseline, kept }) => openedSince(pid, baseline, kept)));
const nothingLeft = (host: Host) => host.processes.map(() => []);

function cases(path: Path) {
	// One host per path: a host start costs seconds on a loaded runner, and ten of them ate each case's budget. Every
	// case takes its own socket baseline, so a case still sees only what its own peers left behind.
	let started: StartedHost | undefined;
	beforeAll(async () => {
		started = await startHost(path);
	}, 120_000);
	afterAll(async () => {
		await started?.teardown();
	}, 120_000);
	const withHost = async (body: (host: Host, peers: Socket[]) => Promise<void>): Promise<void> => {
		if (started === undefined) throw new Error(`the ${path} host did not start`);
		const peers: Socket[] = [];
		try {
			await body(baselinedNow(started.host), peers);
		} finally {
			for (const socket of peers) socket.destroy();
		}
	};

	it("answers a request sent right before the FIN, then ends", () =>
		withHost(async (host, peers) => {
			const all = await Promise.all(
				Array.from({ length: PEERS }, () =>
					finPeer(host.socket, '{"id":"p","type":"get_protocol_info","observe":true}\n', peers),
				),
			);
			for (const records of all) expect(response(records, "p")).toMatchObject({ success: true });
			expect(await released(host)).toEqual(nothingLeft(host));
		}));

	it("answers a slow request (a session open) sent right before the FIN, then ends", () =>
		withHost(async (host, peers) => {
			const records = await finPeer(
				host.socket,
				`${JSON.stringify({ id: "o", type: "open_session", cwd: host.cwd, sessionPath: join(host.sessionDir, "fin.jsonl") })}\n`,
				peers,
			);
			expect(response(records, "o")).toMatchObject({ success: true });
			expect(await released(host)).toEqual(nothingLeft(host));
		}));

	it("answers a partial last line as a record of its own, then ends", () =>
		withHost(async (host, peers) => {
			const records = await finPeer(host.socket, '{"id":"x","ty', peers);
			expect(records).toContainEqual(
				expect.objectContaining({ type: "response", command: "parse", success: false }),
			);
			expect(await released(host)).toEqual(nothingLeft(host));
		}));

	it("ends a connection whose peer sends its FIN without any request", () =>
		withHost(async (host, peers) => {
			await Promise.all(Array.from({ length: PEERS }, () => finPeer(host.socket, "", peers)));
			expect(await released(host)).toEqual(nothingLeft(host));
		}));

	it("releases a connection whose peer destroys it", () =>
		withHost(async (host, peers) => {
			for (let index = 0; index < PEERS; index++) {
				const socket = createConnection(host.socket);
				socket.on("error", () => {});
				peers.push(socket);
				await once(socket, "connect");
				const closed = once(socket, "close");
				socket.destroy();
				await closed;
			}
			expect(await released(host)).toEqual(nothingLeft(host));
		}));
}

describe.skipIf(process.platform === "win32")("a peer's FIN on a host (omo#14725)", () => {
	describe("bare host: the public key filter", () => cases("bare"));
	describe("supervised host: the proxy and the sealed hop", () => cases("supervised"));
});
