import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { acceptInternalConnection, connectInternalConnection } from "../../../src/modes/rpc/internal-channel.ts";
import { attachJsonlLineReader } from "../../../src/modes/rpc/jsonl.ts";
import { rpcAuthProof } from "../../../src/modes/rpc/rpc-auth-proof.ts";

// senpi#7168: a supervised host refused its own supervisor's hop with internal_auth_timeout whenever its event loop
// stalled past the 2 s pre-auth budget, and answered nothing. These tests stall the host's loop for real (a synchronous
// busy wait) and never widen the budget: the deadline must judge served time, read what the peer already sent, and
// refuse a genuinely silent peer with a typed retryable frame.

const key = Buffer.alloc(32, 7);
const BUDGET_MS = 2_000;
const sockets: Duplex[] = [];
const servers: Server[] = [];
const roots: string[] = [];
afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.destroy();
	for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function blockLoopUntil(deadline: number): void {
	while (performance.now() < deadline) {
		// Synchronous on purpose: this is the host's event loop being unable to run.
	}
}

type HopOutcome = { readonly stream?: Duplex; readonly error?: Error; readonly hostSocket: Socket };

async function host(): Promise<{ path: string; deadlineArmedAt: Promise<number>; hop: Promise<HopOutcome> }> {
	const root = mkdtempSync("/tmp/rpc-7168-");
	roots.push(root);
	const path = join(root, "host.sock");
	let armed: (at: number) => void = () => {};
	const deadlineArmedAt = new Promise<number>((resolve) => (armed = resolve));
	let settle: (outcome: HopOutcome) => void = () => {};
	const hop = new Promise<HopOutcome>((resolve) => (settle = resolve));
	const server = createServer((socket) => {
		sockets.push(socket);
		armed(performance.now());
		acceptInternalConnection(socket, key).then(
			(stream) => settle({ stream, hostSocket: socket }),
			(error: Error) => settle({ error, hostSocket: socket }),
		);
	});
	servers.push(server);
	server.listen(path);
	await once(server, "listening");
	return { path, deadlineArmedAt, hop };
}

/** Reads LF-framed replies in arrival order; `next()` resolves on the next record, never by polling. */
function replies(socket: Socket): {
	readonly all: Record<string, unknown>[];
	next(): Promise<Record<string, unknown>>;
} {
	const all: Record<string, unknown>[] = [];
	let taken = 0;
	let waiter: (() => void) | undefined;
	attachJsonlLineReader(socket, (line) => {
		all.push(JSON.parse(line));
		waiter?.();
	});
	return {
		all,
		async next() {
			if (taken === all.length) await new Promise<void>((resolve) => (waiter = resolve));
			waiter = undefined;
			return all[taken++] as Record<string, unknown>;
		},
	};
}

function dial(path: string): Socket {
	const socket = createConnection(path);
	sockets.push(socket);
	return socket;
}

describe.skipIf(process.platform === "win32")("senpi#7168 host pre-auth deadline on a stalled loop", () => {
	it("serves a hop whose frames arrived while the host loop was stalled past the budget", async () => {
		const { path, hop } = await host();
		const socket = dial(path);
		await once(socket, "connect");
		const client = connectInternalConnection(socket, key);
		// The supervisor's get_protocol_info is on the wire; the host cannot run for longer than its whole budget.
		blockLoopUntil(performance.now() + BUDGET_MS + 1_000);
		const [served, stream] = await Promise.all([hop, client]);
		sockets.push(stream);
		expect(served.error).toBeUndefined();
		expect(served.stream?.destroyed).toBe(false);
	});

	it("extends a deadline that fired late because the loop could not run, before any frame arrived", async () => {
		const { path, deadlineArmedAt, hop } = await host();
		const socket = dial(path);
		await once(socket, "connect");
		const armedAt = await deadlineArmedAt;
		// Nothing is buffered when the stalled timer fires: only its own lateness can tell a stall from a silent peer.
		const client = new Promise<Duplex>((resolve, reject) => {
			setTimeout(() => connectInternalConnection(socket, key).then(resolve, reject), BUDGET_MS + 600);
		});
		blockLoopUntil(armedAt + BUDGET_MS + 500);
		const [served, stream] = await Promise.all([hop, client]);
		sockets.push(stream);
		expect(served.error).toBeUndefined();
	});

	it("honours an authenticate already buffered when the deadline fires on time", async () => {
		const { path, deadlineArmedAt, hop } = await host();
		const socket = dial(path);
		const { next } = replies(socket);
		await once(socket, "connect");
		const armedAt = await deadlineArmedAt;
		const clientNonce = "0a".repeat(32);
		socket.write(`${JSON.stringify({ id: "p", type: "get_protocol_info", auth: { client_nonce: clientNonce } })}\n`);
		const info = await next();
		const serverNonce = String((info.data as { auth: { server_nonce: string } }).auth.server_nonce);
		const proof = rpcAuthProof(key, "client", "internal", serverNonce, clientNonce);
		socket.write(`${JSON.stringify({ id: "a", type: "authenticate", client_proof: proof })}\n`);
		// Hold the loop until just past the deadline - late by far less than a stall - so the timer and the buffered
		// authenticate are both ready in the same loop turn.
		blockLoopUntil(armedAt + BUDGET_MS + 30);
		const served = await hop;
		expect(served.error).toBeUndefined();
		expect(await next()).toMatchObject({ id: "a", command: "authenticate", success: true });
	});

	it("extends a deadline whose yield read a first frame, so the authenticate round trip can finish", async () => {
		const { path, deadlineArmedAt, hop } = await host();
		const socket = dial(path);
		await once(socket, "connect");
		const armedAt = await deadlineArmedAt;
		const client = connectInternalConnection(socket, key);
		// get_protocol_info is buffered when the on-time deadline fires; authenticate needs one more round trip after it.
		blockLoopUntil(armedAt + BUDGET_MS + 30);
		const [served, stream] = await Promise.all([hop, client]);
		sockets.push(stream);
		expect(served.error).toBeUndefined();
	});

	it("refuses a genuinely silent peer with a host_busy frame carrying retry_after_ms", async () => {
		const { path, hop } = await host();
		const socket = dial(path);
		const received = replies(socket);
		const closed = once(socket, "close");
		await once(socket, "connect");
		const refused = await hop;
		// PR #8553 review P1: the handshake has rejected but its refusal is still closing; a transport error now must end
		// this hop, not reach the process as an unhandled 'error' event.
		expect(refused.hostSocket.destroyed).toBe(false);
		expect(() => refused.hostSocket.emit("error", new Error("write EPIPE"))).not.toThrow();
		await closed;
		expect(refused.error?.message).toBe("internal_auth_timeout");
		expect(received.all).toEqual([
			{
				type: "response",
				success: false,
				error: "host_busy",
				errorCode: "host_busy",
				errorData: { reason: "internal_auth_timeout", retry_after_ms: BUDGET_MS },
			},
		]);
	});

	it("surfaces a host_busy answer to the supervisor as a typed retryable error", async () => {
		const root = mkdtempSync("/tmp/rpc-7168-busy-");
		roots.push(root);
		const path = join(root, "host.sock");
		const server = createServer((peer) => {
			sockets.push(peer);
			peer.end(
				`${JSON.stringify({ type: "response", success: false, error: "host_busy", errorCode: "host_busy", errorData: { reason: "internal_auth_timeout", retry_after_ms: BUDGET_MS } })}\n`,
			);
		});
		servers.push(server);
		server.listen(path);
		await once(server, "listening");
		await expect(connectInternalConnection(dial(path), key)).rejects.toMatchObject({
			name: "InternalHopBusyError",
			retryAfterMs: BUDGET_MS,
		});
	});
});
