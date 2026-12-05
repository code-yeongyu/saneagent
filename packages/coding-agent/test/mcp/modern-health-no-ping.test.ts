import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { ensureMcpToolCallConnection } from "../../src/core/extensions/builtin/mcp/health.ts";
import {
	configureMcpConnectionLifecycle,
	disposeMcpConnectionLifecycle,
	getMcpLifecycleDebugSnapshot,
	MCP_KEEP_ALIVE_INTERVAL_MS,
} from "../../src/core/extensions/builtin/mcp/idle.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";
import { waitForCondition } from "./fixtures/service-lifecycle.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await cleanupMrtrConnections();
});

type Era = "http" | "stdio";

/** A modern connection plus the fixture's method log, read in-process (HTTP) or from the child's log file (stdio). */
async function modernConnection(era: Era) {
	if (era === "http") {
		const opened = await connect([]);
		return { ...opened, methods: () => [...opened.script.methodLog] };
	}
	const dir = await mkdtemp(join(tmpdir(), "mcp-no-ping-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const log = join(dir, "methods.log");
	const opened = await connect([], "stdio", true, undefined, { stdioFlags: ["--method-log", log] });
	return { ...opened, methods: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

const count = (methods: readonly string[], method: string) => methods.filter((entry) => entry === method).length;

// MCP conformance D-23: 2026-07-28 removed ping and a modern server answers it 404/-32601 (strict fixture, X-3).
// No call site may send it on a modern connection, or every call after 30 s of quiet degrades and reconnects.
describe.each(["http", "stdio"] as const)("modern %s liveness", (era) => {
	it("skips the pre-call staleness probe and keeps the connection", async () => {
		const { client, connection, methods } = await modernConnection(era);
		const states: string[] = [];
		connection.onStateChange((event) => {
			states.push(event.state);
		});
		vi.useFakeTimers({ toFake: ["Date"] });
		await ensureMcpToolCallConnection(connection);
		await expect(client.callTool({ name: "fixture" })).resolves.toHaveProperty("content");
		vi.setSystemTime(Date.now() + 31_000);
		await ensureMcpToolCallConnection(connection);
		await expect(client.callTool({ name: "fixture" })).resolves.toHaveProperty("content");

		expect(methods()).not.toContain("ping");
		expect(count(methods(), "server/discover")).toBe(1);
		expect(count(methods(), "tools/call")).toBe(2);
		expect(states).toEqual([]);
	});

	it("probes a keep-alive connection with server/discover and stays connected", async () => {
		const { connection, logger, methods } = await modernConnection(era);
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		configureMcpConnectionLifecycle(
			connection,
			normalizeServer({ type: "http", url: "http://fixture.invalid/mcp", auth: false, lifecycle: "keep-alive" }),
			logger,
		);
		cleanups.push(async () => disposeMcpConnectionLifecycle(connection));
		const states: string[] = [];
		connection.onStateChange((event) => {
			states.push(event.state);
		});
		for (let tick = 1; tick <= 3; tick++) {
			await vi.advanceTimersByTimeAsync(MCP_KEEP_ALIVE_INTERVAL_MS);
			await waitForCondition(() => methods().length > tick, 10_000);
			await waitForCondition(() => getMcpLifecycleDebugSnapshot(connection)?.inFlight === 0, 10_000);
		}

		expect(methods()).not.toContain("ping");
		expect(count(methods(), "server/discover")).toBe(4);
		expect(states).toEqual([]);
		expect(connection.state).toBe("connected");
	});
});
