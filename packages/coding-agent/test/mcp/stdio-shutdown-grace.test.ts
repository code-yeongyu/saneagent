import { execFile } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import {
	connectMcpTransport,
	createMcpTransport,
	type McpTransportConnection,
	shutdownMcpTransport,
} from "../../src/core/extensions/builtin/mcp/transport.ts";
import { assertProcessDead, stdioFixtureCommand } from "./fixtures/spawn-fixture.ts";
import { driveVirtualClockUntil, whenFile } from "./fixtures/virtual-clock.ts";

// D-30 (MCP conformance): spec 2026-07-28 basic/transports/stdio Shutdown - close stdin, wait for the server
// to exit, then SIGTERM, then SIGKILL. The client clock is virtual; the fixture is gated by files only.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Files = { eof: string; gate: string; done: string; sigterm: string };

async function startServer(
	extraArgs: string[] = [],
): Promise<{ connection: McpTransportConnection; pid: number; files: Files }> {
	const root = await mkdtemp(join(tmpdir(), "senpi-mcp-shutdown-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const files = {
		eof: join(root, "eof"),
		gate: join(root, "exit.gate"),
		done: join(root, "done"),
		sigterm: join(root, "sigterm"),
	};
	const fixture = stdioFixtureCommand();
	const connection = createMcpTransport({
		config: normalizeServer({
			command: fixture.command,
			args: [
				...fixture.args,
				"--eof-marker",
				files.eof,
				"--exit-gate",
				files.gate,
				"--done-marker",
				files.done,
				"--sigterm-marker",
				files.sigterm,
				...extraArgs,
			],
		}),
		logger: createMcpLogger("shutdown-stdio", { logDir: root }),
		serverName: "shutdown-stdio",
	});
	await connectMcpTransport(connection);
	const pid = connection.getRootPid();
	if (pid === null) throw new Error("stdio transport did not expose a root pid");
	cleanups.push(async () => {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone: the expected outcome of every case.
		}
	});
	return { connection, pid, files };
}

/**
 * Process-tree discovery runs child processes (pgrep) after a stage timer fires. Running one more child to
 * completion orders the test after any discovery the elapsed virtual time already started.
 */
async function settleChildProcessWork(): Promise<void> {
	await promisify(execFile)(process.execPath, ["-e", ""]);
}

const VIRTUAL_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = {
	toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
};

describe("stdio shutdown grace (D-30)", () => {
	it("lets the server finish its end-of-input cleanup before any signal", async () => {
		const { connection, pid, files } = await startServer();
		vi.useFakeTimers(VIRTUAL_TIMERS);
		const shutdown = shutdownMcpTransport(connection);
		await whenFile(files.eof);
		await vi.advanceTimersByTimeAsync(400);
		await settleChildProcessWork();
		writeFileSync(files.gate, "open\n");
		await shutdown;
		vi.useRealTimers();

		expect(existsSync(files.done)).toBe(true);
		expect(existsSync(files.sigterm)).toBe(false);
		await assertProcessDead(pid);
	});

	it("sends SIGTERM after the 2 s grace and SIGKILL 2 s later to a server that ignores it", async () => {
		const { connection, pid, files } = await startServer(["--ignore-sigterm"]);
		vi.useFakeTimers(VIRTUAL_TIMERS);
		const shutdown = shutdownMcpTransport(connection);
		await whenFile(files.eof);
		await vi.advanceTimersByTimeAsync(1_900);
		expect(existsSync(files.sigterm)).toBe(false);
		await vi.advanceTimersByTimeAsync(100);
		await whenFile(files.sigterm);
		await driveVirtualClockUntil(shutdown);
		vi.useRealTimers();

		expect(existsSync(files.done)).toBe(false);
		await assertProcessDead(pid);
	});

	it("keeps the short stages when senpi itself is exiting", async () => {
		const { connection, pid, files } = await startServer();
		vi.useFakeTimers(VIRTUAL_TIMERS);
		const shutdown = shutdownMcpTransport(connection, { mode: "exit" });
		await whenFile(files.eof);
		await vi.advanceTimersByTimeAsync(100);
		await whenFile(files.sigterm);
		await driveVirtualClockUntil(shutdown);
		vi.useRealTimers();

		expect(existsSync(files.done)).toBe(false);
		await assertProcessDead(pid);
	});
});
