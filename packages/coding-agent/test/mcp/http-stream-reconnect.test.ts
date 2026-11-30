import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import type { ConnectError } from "../../src/core/extensions/builtin/mcp/errors.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { isMcpSdkReconnectExhausted } from "../../src/core/extensions/builtin/mcp/sdk.lazy.ts";
import { waitForCondition } from "./fixtures/service-lifecycle.ts";
import { spawnHttpFixture } from "./fixtures/spawn-fixture.ts";

// D-32 (MCP conformance): the legacy server-to-client GET stream must survive a short outage, and a
// stream the SDK gave up on must hand the connection to reconnect (spec streamable-http resumability).
// The fixture drops the first GET stream, then answers the next n GETs with 503. A stream that opens and
// closes would not do: the SDK restarts its attempt count whenever a stream opens.

const VIRTUAL_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = { toFake: ["setTimeout", "clearTimeout", "Date"] };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function connectThroughOutage(failures: number) {
	const root = await mkdtemp(join(tmpdir(), "senpi-mcp-stream-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const getLog = join(root, "get.log");
	const fixture = await spawnHttpFixture([
		"--tools",
		"1",
		"--emit-list-changed",
		"--get-stream-failures",
		String(failures),
		"--get-log",
		getLog,
	]);
	cleanups.push(fixture.cleanup);
	const connection = new ServerConnection({
		serverName: "stream-fixture",
		config: normalizeServer({ type: "http", url: fixture.url, auth: false }),
		logger: createMcpLogger("stream-fixture", { logDir: root }),
	});
	cleanups.push(() => connection.dispose());
	await connection.connect();
	const errors: Error[] = [];
	const client = connection.client;
	const previous = client.onerror;
	client.onerror = (error) => {
		errors.push(error);
		previous?.(error);
	};
	const gets = () => (existsSync(getLog) ? readFileSync(getLog, "utf8").split("\n").filter(Boolean) : []);
	return { connection, errors, gets };
}

/** Advances the client's virtual clock with a real I/O turn per step until `done()` or 60 virtual seconds. */
async function driveBackoff(done: () => boolean): Promise<void> {
	for (let elapsed = 0; elapsed < 60_000 && !done(); elapsed += 100) {
		await vi.advanceTimersByTimeAsync(100);
		for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

describe("legacy notification stream reconnects (D-32)", () => {
	it("reopens the stream after three failed attempts and delivers list_changed", async () => {
		const { connection, gets } = await connectThroughOutage(3);
		vi.useFakeTimers(VIRTUAL_TIMERS);
		await driveBackoff(() => gets().filter((line) => line === "open").length >= 2);
		vi.useRealTimers();
		expect(gets()).toEqual(["open", "fail", "fail", "fail", "open"]);

		let notified = false;
		connection.onToolsChanged((event) => {
			if (event.cause === "notification") notified = true;
		});
		await connection.client.callTool({ name: "tool_1", arguments: {} });
		await waitForCondition(() => notified, 5_000);
		expect(connection.state).toBe("connected");
	});

	it("degrades the connection once the SDK gives up reopening the stream", async () => {
		const { connection, errors } = await connectThroughOutage(99);
		vi.useFakeTimers(VIRTUAL_TIMERS);
		await driveBackoff(() => connection.state !== "connected");
		vi.useRealTimers();

		expect(connection.state).toBe("degraded");
		expect(connection.lastError).toMatchObject({ phase: "stream", retriable: true } satisfies Partial<ConnectError>);
		expect(errors.filter(isMcpSdkReconnectExhausted)).toHaveLength(1);
	});
});
