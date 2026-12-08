/**
 * senpi#5188: a client that connected to the supervisor's public socket before the drain began, but whose hop reaches
 * the host only after it, is a client of this generation: it gets the handoff announcement, never a bare close. The test
 * is the supervisor: it starts the real host child with its key and drives the real hop protocol, naming the public
 * connect time the way the supervisor's proxy does. Guards the supervisor-to-host hop contract (`client_connected_at`).
 */
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnHostChild } from "../../../src/modes/rpc/host-lifecycle-launch.ts";
import { waitForListener } from "../../../src/modes/rpc/host-lifecycle-readiness.ts";
import { connectInternalConnection } from "../../../src/modes/rpc/internal-channel.ts";
import { attachJsonlLineReader } from "../../../src/modes/rpc/jsonl.ts";
import {
	GENERATION_HOST_ARGS,
	generationEnv,
	generationScratch,
	HeldAnthropicModel,
	openedSessionId,
	reapProcessesUnder,
	type WireRecord,
} from "../../helpers/rpc-generation-support.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 60_000);

class Hop {
	readonly records: WireRecord[] = [];
	readonly ended: Promise<void>;
	readonly stream: Duplex;
	private readonly waiters = new Set<() => void>();

	constructor(stream: Duplex) {
		this.stream = stream;
		this.ended = new Promise((resolve) => stream.once("close", () => resolve()));
		stream.on("error", () => {});
		attachJsonlLineReader(stream, (line) => {
			this.records.push(JSON.parse(line));
			for (const notify of this.waiters) notify();
		});
	}

	send(record: WireRecord): void {
		this.stream.write(`${JSON.stringify(record)}\n`);
	}

	waitFor(predicate: (record: WireRecord) => boolean): Promise<WireRecord> {
		return new Promise((resolve, reject) => {
			const check = () => {
				const found = this.records.find(predicate);
				if (found === undefined) return;
				this.waiters.delete(check);
				resolve(found);
			};
			this.waiters.add(check);
			void this.ended.then(() => {
				if (this.waiters.delete(check))
					reject(new Error(`hop closed before the record: ${JSON.stringify(this.records)}`));
			});
			check();
		});
	}
}

async function supervisedHost() {
	const qa = generationScratch("5188");
	const held = await HeldAnthropicModel.start();
	writeRpcModelsJson(qa.agentDir, held.origin);
	for (const [name, value] of Object.entries(generationEnv(qa))) vi.stubEnv(name, value);
	const internalSocket = join(qa.root, "hop.sock");
	const daemonDir = join(qa.root, "daemon");
	// The supervisor creates its generation's directory before it starts the host (host-daemon-registration.ts).
	await mkdir(join(daemonDir, "generations", "generation-5188"), { recursive: true, mode: 0o700 });
	const key = randomBytes(32);
	const child = spawnHostChild({
		launch: {
			socket: qa.socket,
			hostArgs: [...GENERATION_HOST_ARGS, "--session-runtime", "in-process"],
			agentDir: qa.agentDir,
		},
		internalSocket,
		internal: { secretPath: join(qa.root, "unused-secret") },
		internalKey: key,
		daemonDir,
		instanceId: "generation-5188",
		cleanupPaths: [],
		publicSocket: qa.socket,
		trustHandOff: {},
	});
	cleanups.push(async () => {
		held.release();
		await held.close();
		child.kill("SIGKILL");
		await reapProcessesUnder(qa.root);
		await rm(qa.root, { recursive: true, force: true });
	});
	await waitForListener(internalSocket, 60_000, undefined, key);
	const hop = async (clientConnectedAt?: number) =>
		new Hop(
			await connectInternalConnection(
				createConnection(internalSocket),
				key,
				clientConnectedAt === undefined ? {} : { clientConnectedAt },
			),
		);
	return { qa, held, child, hop };
}

describe.skipIf(process.platform === "win32")("a hop that lands after the drain began (senpi#5188)", () => {
	it("#given a client that connected before the drain #when its hop reaches the host after the drain began #then it receives the handoff announcement", async () => {
		// given: a turn keeps the drain open, and a public client connected before it began
		const { qa, held, child, hop } = await supervisedHost();
		const attached = await hop();
		attached.send({ id: "open", type: "open_session", cwd: qa.cwd, sessionPath: join(qa.sessionDir, "s.jsonl") });
		const sessionId = openedSessionId(await attached.waitFor((record) => record.id === "open"));
		attached.send({ id: "prompt", type: "prompt", sessionId, message: "hold this turn" });
		await held.requested;
		const connectedBeforeDrain = Date.now() - 1_000;

		// when: the drain begins, and only then does that client's hop reach the host
		const announced = attached.waitFor((record) => record.type === "host_superseded");
		child.kill("SIGUSR1");
		await announced;
		const late = await hop(connectedBeforeDrain);

		// then
		expect(await late.waitFor((record) => record.type === "host_superseded")).toMatchObject({
			instanceId: "generation-5188",
			successor: null,
		});
		await late.ended;
	});

	it("#given a client that connected after the drain began #when its hop arrives #then it is closed without the announcement", async () => {
		const { qa, held, child, hop } = await supervisedHost();
		const attached = await hop();
		attached.send({ id: "open", type: "open_session", cwd: qa.cwd, sessionPath: join(qa.sessionDir, "s.jsonl") });
		const sessionId = openedSessionId(await attached.waitFor((record) => record.id === "open"));
		attached.send({ id: "prompt", type: "prompt", sessionId, message: "hold this turn" });
		await held.requested;

		const announced = attached.waitFor((record) => record.type === "host_superseded");
		child.kill("SIGUSR1");
		await announced;
		const late = await hop(Date.now() + 60_000).catch(() => undefined);

		if (late !== undefined) await late.ended;
		expect(late?.records.some((record) => record.type === "host_superseded") ?? false).toBe(false);
	});
});
