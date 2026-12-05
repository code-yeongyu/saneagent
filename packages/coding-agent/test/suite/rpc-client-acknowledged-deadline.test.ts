import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { RpcClient, RpcTransportGoneError } from "../../src/modes/rpc/rpc-client.ts";
import {
	OPEN_AFTER_QUEUED_DEADLINE_MS,
	PROMPT_AFTER_QUEUED_DEADLINE_MS,
	REQUEST_DEADLINE_MS,
} from "../../src/modes/rpc/rpc-request-deadline.ts";
import { answerProtocolInfo } from "../helpers/rpc-legacy-protocol.ts";

interface FakeHost {
	readonly client: RpcClient;
	readonly request: Promise<{ id: string; type: string }>;
	send(record: object): void;
	drop(): void;
	close(): void;
}

async function fakeHost(): Promise<FakeHost> {
	const directory = mkdtempSync(join(tmpdir(), "rpc-client-ack-deadline-"));
	const socketPath = join(directory, "rpc.sock");
	let peer: Socket | undefined;
	const request = Promise.withResolvers<{ id: string; type: string }>();
	const server: Server = createServer((socket) => {
		peer = socket;
		let received = "";
		socket.on("data", (chunk) => {
			received += chunk.toString();
			for (let newline = received.indexOf("\n"); newline !== -1; newline = received.indexOf("\n")) {
				const record = JSON.parse(received.slice(0, newline));
				received = received.slice(newline + 1);
				if (!answerProtocolInfo(socket, record)) request.resolve(record);
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	const client = new RpcClient({ socketPath });
	await client.start();
	return {
		client,
		request: request.promise,
		send: (record) => peer?.write(`${JSON.stringify(record)}\n`),
		drop: () => peer?.destroy(),
		close: () => {
			void client.stop();
			server.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

function queuedSeen(client: RpcClient): Promise<void> {
	return new Promise((resolve) => {
		client.onEvent((event) => {
			if (event.type === "queued") resolve();
		});
	});
}

// A `queued` record means the host received the request; from then on the client waits past the
// ordinary request deadline, up to the request's own ceiling, and names the stall when it gives up.
describe.each([
	{
		command: "open_session",
		issue: "senpi#2209",
		send: (client: RpcClient): Promise<unknown> => client.openSession({ cwd: "/tmp" }),
		lateMs: REQUEST_DEADLINE_MS + 27_000,
		answer: { sessionId: "s", state: {} },
		accepted: expect.objectContaining({ sessionId: "s" }),
		stalledQueue: { position: 3, in_flight: 2 },
		ceilingMs: OPEN_AFTER_QUEUED_DEADLINE_MS,
		stalled: "accepted by the host at queue position 3",
	},
	{
		command: "prompt",
		issue: "senpi#2871",
		send: (client: RpcClient): Promise<unknown> => client.prompt("first prompt of a child"),
		lateMs: REQUEST_DEADLINE_MS + 15_000,
		answer: { disposition: "started" },
		accepted: "started",
		stalledQueue: { position: 1, in_flight: 0 },
		ceilingMs: PROMPT_AFTER_QUEUED_DEADLINE_MS,
		stalled: "prompt was received by the host but not accepted",
	},
])("RpcClient $command deadline after the host acknowledged it ($issue)", (row) => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test("an acknowledged request is answered after the request deadline", async () => {
		const host = await fakeHost();
		try {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const sent = row.send(host.client);
			const { id } = await host.request;
			const acknowledged = queuedSeen(host.client);
			host.send({ type: "queued", for_request: id, position: 1, in_flight: 0 });
			await acknowledged;
			await vi.advanceTimersByTimeAsync(row.lateMs);
			host.send({ type: "response", id, command: row.command, success: true, data: row.answer });
			await expect(sent).resolves.toEqual(row.accepted);
		} finally {
			host.close();
		}
	});

	test("an unacknowledged request still fails at the request deadline", async () => {
		const host = await fakeHost();
		try {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const failed = expect(row.send(host.client)).rejects.toThrow(`Timeout waiting for response to ${row.command}`);
			await host.request;
			await vi.advanceTimersByTimeAsync(REQUEST_DEADLINE_MS);
			await failed;
		} finally {
			host.close();
		}
	});

	test("an acknowledged request that is never answered fails at its own ceiling, naming the stall", async () => {
		const host = await fakeHost();
		try {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const failed = expect(row.send(host.client)).rejects.toThrow(row.stalled);
			const { id } = await host.request;
			const acknowledged = queuedSeen(host.client);
			host.send({ type: "queued", for_request: id, ...row.stalledQueue });
			await acknowledged;
			await vi.advanceTimersByTimeAsync(row.ceilingMs);
			await failed;
		} finally {
			host.close();
		}
	});

	test("a transport lost after the acknowledgement rejects at once", async () => {
		const host = await fakeHost();
		try {
			const sent = row.send(host.client);
			const { id } = await host.request;
			const acknowledged = queuedSeen(host.client);
			host.send({ type: "queued", for_request: id, position: 1, in_flight: 0 });
			await acknowledged;
			host.drop();
			await expect(sent).rejects.toBeInstanceOf(RpcTransportGoneError);
		} finally {
			host.close();
		}
	});
});
