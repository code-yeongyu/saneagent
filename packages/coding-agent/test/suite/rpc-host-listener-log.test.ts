import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logListenerLoss } from "../../src/modes/rpc/host-listener-log.ts";
import { sandbox, teardown } from "./rpc-public-auth-harness.ts";

// oh-my-openagent#14725: a host whose own listener closed kept running its sessions, refused every client and logged
// nothing. A real listener is closed here; the host must say so unless it is shutting down.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function stderrLines(): string[] {
	const lines: string[] = [];
	const write = process.stderr.write.bind(process.stderr);
	vi.spyOn(process.stderr, "write").mockImplementation((chunk, ...rest) => {
		if (typeof chunk === "string" && chunk.startsWith("senpi rpc socket listener")) {
			lines.push(chunk);
			return true;
		}
		return write(chunk, ...(rest as []));
	});
	return lines;
}

async function listening(shuttingDown: () => boolean): Promise<Server> {
	const qa = await sandbox();
	cleanups.push(() => teardown(qa.root));
	const path = join(qa.root, "host.sock");
	const server = logListenerLoss(createServer(), path, shuttingDown);
	await new Promise<void>((resolve) => server.listen(path, resolve));
	return server;
}

const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

describe.skipIf(process.platform === "win32")("a host listener lost outside shutdown (omo#14725)", () => {
	it("logs a listener that closes while the host is not shutting down", async () => {
		const lines = stderrLines();
		const server = await listening(() => false);
		await close(server);
		expect(lines).toEqual([
			expect.stringMatching(/^senpi rpc socket listener closed: .*host\.sock accepts no connection\n$/),
		]);
	});

	it("stays silent when the listener closes for the host's own shutdown", async () => {
		const lines = stderrLines();
		const server = await listening(() => true);
		await close(server);
		expect(lines).toEqual([]);
	});

	it("logs a listener error outside shutdown", async () => {
		const lines = stderrLines();
		const server = await listening(() => false);
		server.emit("error", new Error("EMFILE: too many open files"));
		await close(server);
		expect(lines).toEqual([
			"senpi rpc socket listener failed: EMFILE: too many open files\n",
			expect.stringMatching(/^senpi rpc socket listener closed: /),
		]);
	});
});
