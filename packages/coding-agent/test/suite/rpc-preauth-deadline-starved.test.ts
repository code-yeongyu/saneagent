import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachJsonlLineReader, serializeJsonLine } from "../../src/modes/rpc/jsonl.ts";
import { PublicRpcConnection } from "../../src/modes/rpc/rpc-public-auth.ts";
import { RpcPublicEndpoint } from "../../src/modes/rpc/rpc-public-key.ts";
import { authenticateSocket, SOCKET_HANDSHAKE_TIMEOUT_MS } from "../../src/modes/rpc/socket-transport.ts";
import { Peer, proof, sandbox, teardown, type Wire } from "./rpc-public-auth-harness.ts";

/**
 * A host whose event loop is starved (a loaded box) wakes after the pre-auth deadline has passed. Its timers run before it
 * reads the sockets, so a client whose first frame arrived on time used to be judged as if it had said nothing: in grace it
 * was served as a keyless client (its challenge lost), enforcing dropped it. The deadline measures the client's lateness,
 * not the host's stall (omo#15004, omo#14993).
 *
 * The stall is a virtual clock: `Date.now` moves on while no timer runs, then the deadline timer fires late, before the
 * frame already written to the socket has been read. (`vi.setSystemTime` cannot model it: it shifts pending timers too.)
 */

const STALL_MS = 5 * SOCKET_HANDSHAKE_TIMEOUT_MS;
const DEPRECATION = "did not prove the endpoint key";
const DROPPED = "dropped an unauthenticated connection";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let now = 0;

function virtualClock(): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	now = 1_000_000;
	vi.spyOn(Date, "now").mockImplementation(() => now);
}

function elapse(ms: number): void {
	now += ms;
	vi.advanceTimersByTime(ms);
}

function stalledHostWakes(): void {
	now += STALL_MS;
	elapse(SOCKET_HANDSHAKE_TIMEOUT_MS + 1);
}

async function listen(path: string, handle: (socket: Socket) => void) {
	const sockets = new Set<Socket>();
	let accept: () => void = () => {};
	const accepted = new Promise<void>((resolve) => {
		accept = resolve;
	});
	const server: Server = createServer((socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		handle(socket);
		accept();
	});
	await new Promise<void>((resolve) => server.listen(path, resolve));
	cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return { accepted };
}

async function publicEndpoint(requireToken: boolean) {
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const qa = await sandbox();
	cleanups.push(() => teardown(qa.root));
	const key = new RpcPublicEndpoint(qa.agentDir, qa.socket);
	cleanups.push(() => key.dispose());
	await key.publish();
	const { accepted } = await listen(qa.socket, (socket) => {
		const router = new PublicRpcConnection(socket, key, requireToken).stream;
		router.on("error", () => {});
		attachJsonlLineReader(router, (line) => {
			const request = JSON.parse(line) as Wire;
			const known = request.type !== "authenticate";
			router.write(
				serializeJsonLine({
					type: "response",
					id: request.id,
					command: request.type,
					success: known,
					...(known ? { data: {} } : { error: "unknown command", errorCode: "unknown_command" }),
				}),
			);
		});
	});
	const lines = (needle: string) =>
		stderr.mock.calls.map(([text]) => String(text)).filter((text) => text.includes(needle));
	return { qa, key, accepted, lines };
}

async function connect(path: string): Promise<Peer> {
	const peer = await Peer.connect(path);
	cleanups.push(async () => {
		peer.socket.destroy();
		await peer.closed;
	});
	return peer;
}

async function handshakeThroughStall(host: Awaited<ReturnType<typeof publicEndpoint>>) {
	const peer = await connect(host.qa.socket);
	await host.accepted;
	const nonce = randomBytes(32).toString("hex");
	peer.socket.write(
		`${JSON.stringify({ id: "p", type: "get_protocol_info", auth: { client_nonce: nonce } })}\n`,
	);
	stalledHostWakes();
	const answer = await peer.waitFor((record) => record.id === "p");
	const auth = (answer.data as { auth?: { launch_id: string; server_nonce: string } } | undefined)?.auth;
	expect(answer).toHaveProperty("data.auth.server_proof");
	if (auth === undefined) throw new Error("the host offered no challenge");
	const client_proof = proof(host.key.key, "senpi-rpc-client", auth.launch_id, auth.server_nonce, nonce);
	return { peer, answer: await peer.request({ id: "a", type: "authenticate", client_proof }) };
}

describe.skipIf(process.platform === "win32")("pre-auth deadline on a starved host (omo#15004)", () => {
	it("grace: a keyed client whose challenge arrived during the stall is challenged and authenticated, not served keyless", async () => {
		virtualClock();
		const host = await publicEndpoint(false);
		const { answer } = await handshakeThroughStall(host);
		expect(answer).toMatchObject({ command: "authenticate", success: true });
		expect(host.lines(DEPRECATION)).toEqual([]);
	});

	it("enforcing: a keyed client whose challenge arrived during the stall is authenticated, not dropped", async () => {
		virtualClock();
		const host = await publicEndpoint(true);
		const { answer } = await handshakeThroughStall(host);
		expect(answer).toMatchObject({ command: "authenticate", success: true });
		expect(host.lines(DROPPED)).toEqual([]);
	});

	it("enforcing: a client still silent a full window after the stall is dropped at the deadline", async () => {
		virtualClock();
		const host = await publicEndpoint(true);
		const peer = await connect(host.qa.socket);
		await host.accepted;
		stalledHostWakes();
		expect(host.lines(DROPPED)).toEqual([]);
		elapse(SOCKET_HANDSHAKE_TIMEOUT_MS + 1);
		await peer.closed;
		expect(host.lines(DROPPED)).toEqual([expect.stringContaining("pre-auth deadline")]);
	});

	it("socket secret: a secret that arrived during the stall authenticates the connection", async () => {
		virtualClock();
		const qa = await sandbox();
		cleanups.push(() => teardown(qa.root));
		const secret = randomBytes(32);
		let authenticated = false;
		const { accepted } = await listen(qa.socket, (socket) =>
			authenticateSocket(socket, secret, () => {
				authenticated = true;
				socket.write("ok\n");
			}),
		);
		const client = createConnection(qa.socket);
		cleanups.push(async () => {
			client.destroy();
		});
		await once(client, "connect");
		await accepted;
		client.write(secret);
		stalledHostWakes();
		await once(client, "data");
		expect(authenticated).toBe(true);
	});

	it("socket secret: a client still silent a full window after the stall is disconnected", async () => {
		virtualClock();
		const qa = await sandbox();
		cleanups.push(() => teardown(qa.root));
		const { accepted } = await listen(qa.socket, (socket) => authenticateSocket(socket, randomBytes(32), () => {}));
		const client = createConnection(qa.socket);
		client.on("error", () => {});
		const closed = once(client, "close");
		await once(client, "connect");
		await accepted;
		stalledHostWakes();
		elapse(SOCKET_HANDSHAKE_TIMEOUT_MS + 1);
		await closed;
		expect(client.destroyed).toBe(true);
	});
});
