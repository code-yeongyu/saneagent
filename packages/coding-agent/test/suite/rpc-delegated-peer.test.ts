import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Peer } from "./rpc-delegated-peer.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

async function pair(): Promise<{ readonly peer: Peer; readonly host: Socket }> {
	const dir = mkdtempSync(join(tmpdir(), "peer-wait-"));
	const path = join(dir, "s.sock");
	const accepted = Promise.withResolvers<Socket>();
	const server: Server = createServer((socket) => accepted.resolve(socket));
	await new Promise<void>((resolve) => server.listen(path, resolve));
	const client = createConnection(path);
	await new Promise<void>((resolve) => client.once("connect", () => resolve()));
	const host = await accepted.promise;
	cleanups.push(() => {
		client.destroy();
		host.destroy();
		server.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { peer: new Peer(client, "p"), host };
}

function firstLine(socket: Socket): Promise<Record<string, unknown>> {
	return new Promise((resolve) => {
		let buffered = "";
		socket.on("data", (chunk: Buffer) => {
			buffered += chunk.toString("utf8");
			const end = buffered.indexOf("\n");
			if (end >= 0) resolve(JSON.parse(buffered.slice(0, end)) as Record<string, unknown>);
		});
	});
}

it("resolves an answer whenever the host sends it, with no wall-clock deadline", async () => {
	const { peer, host } = await pair();
	const request = firstLine(host);
	const answered = peer.send({ type: "get_state" });
	const { id } = await request;
	host.write(`${JSON.stringify({ id, type: "response", command: "get_state", success: true })}\n`);
	expect(await answered).toMatchObject({ id, success: true });
});

it("rejects a pending answer and a pending frame the moment the host closes the connection", async () => {
	const { peer, host } = await pair();
	const request = firstLine(host);
	const answered = peer.send({ type: "open_session" });
	const framed = peer.frame((record) => record.type === "never");
	await request;
	host.destroy();
	await expect(answered).rejects.toThrow(/p: no answer to open_session p-1: p: connection closed/);
	await expect(framed).rejects.toThrow(/p: no matching frame: p: connection closed/);
	await expect(peer.send({ type: "get_state" })).rejects.toThrow(/connection closed/);
});
