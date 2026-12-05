import { once } from "node:events";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostAdmission } from "../../src/modes/rpc/host-admission.ts";
import { PROXY_CLIENT_END_GRACE_MS } from "../../src/modes/rpc/host-admission-proxy.ts";
import { ClientOccupancy } from "../../src/modes/rpc/host-client-occupancy.ts";
import { createPublicProxy } from "../../src/modes/rpc/host-lifecycle-proxy.ts";
import { sandbox, teardown } from "./rpc-public-auth-harness.ts";

// oh-my-openagent#14725: the supervisor's public proxy in process, with its host child replaced by a listener the test
// controls. A failed hop's log and refusal are owned by rpc-stopping-proxy.test.ts (senpi#7388).
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(server: Server, path: string): Promise<void> {
	await new Promise<void>((resolve) => server.listen(path, resolve));
	const open = new Set<Socket>();
	server.on("connection", (socket) => {
		open.add(socket);
		socket.once("close", () => open.delete(socket));
	});
	cleanups.push(async () => {
		for (const socket of open) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
}

async function proxy(internalSocket: string) {
	const qa = await sandbox();
	cleanups.push(() => teardown(qa.root));
	const server = createPublicProxy({
		internalSocket,
		clients: new ClientOccupancy(() => {}),
		admission: new HostAdmission({ protocolVersion: 1 }),
		onDetach: () => {},
	});
	await listen(server, qa.socket);
	return qa;
}

async function connect(path: string, allowHalfOpen = false): Promise<Socket> {
	const socket = createConnection({ path, allowHalfOpen });
	socket.on("error", () => {});
	cleanups.push(async () => {
		socket.destroy();
	});
	await once(socket, "connect");
	return socket;
}

describe.skipIf(process.platform === "win32")("the supervisor's public proxy and its hop (omo#14725)", () => {
	it("delivers the reply in flight at the client's FIN through an unsealed hop, then ends the client", async () => {
		const hostRoot = await sandbox();
		cleanups.push(() => teardown(hostRoot.root));
		const internalSocket = join(hostRoot.root, "host.sock");
		const host = createServer({ allowHalfOpen: true }, (socket) => {
			socket.on("error", () => {});
			let input = "";
			socket.on("data", (chunk: Buffer) => {
				input += chunk.toString();
			});
			// The host answers only once the forwarded FIN arrived: the reply is still in flight at the client's FIN.
			socket.once("end", () => {
				const request = JSON.parse(input.trim()) as { id: string };
				socket.end(
					`${JSON.stringify({ type: "response", id: request.id, command: "list_sessions", success: true })}\n`,
				);
			});
		});
		await listen(host, internalSocket);
		const qa = await proxy(internalSocket);
		const client = await connect(qa.socket, true);
		let received = "";
		client.on("data", (chunk: Buffer) => {
			received += chunk.toString();
		});
		const ended = once(client, "end");
		client.end('{"id":"r","type":"list_sessions"}\n');
		await ended;
		expect(JSON.parse(received.trim())).toMatchObject({ id: "r", success: true });
	});

	it("cuts a client at the grace when the host side never ends after the client's FIN", async () => {
		const hostRoot = await sandbox();
		cleanups.push(() => teardown(hostRoot.root));
		const internalSocket = join(hostRoot.root, "host.sock");
		const forwardedFin = new Promise<void>((resolve) => {
			const host = createServer({ allowHalfOpen: true }, (socket) => {
				socket.on("error", () => {});
				socket.resume();
				socket.once("end", () => resolve());
			});
			void listen(host, internalSocket);
		});
		const qa = await proxy(internalSocket);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const client = await connect(qa.socket, true);
		client.resume();
		const ended = once(client, "end");
		client.end();
		await forwardedFin;
		expect(client.readableEnded).toBe(false);
		await vi.advanceTimersByTimeAsync(PROXY_CLIENT_END_GRACE_MS);
		await ended;
	});
});
