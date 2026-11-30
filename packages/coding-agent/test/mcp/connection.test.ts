import { readFileSync, watch } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import {
	ServerConnection,
	type ServerConnectionStateChangedEvent,
	type ServerConnectionToolsChangedEvent,
} from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { VERSION } from "../../src/config.ts";
import { MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";
import { stdioFixtureCommand } from "./fixtures/spawn-fixture.ts";

const cleanupTasks: Array<() => Promise<void>> = [];
const connections: ServerConnection[] = [];

afterEach(async () => {
	for (const connection of connections.splice(0).reverse()) {
		await connection.dispose();
	}
	for (const cleanup of cleanupTasks.splice(0).reverse()) {
		await cleanup();
	}
});

describe("ServerConnection state machine", () => {
	it("coalesces concurrent connect calls into one fixture spawn and emits one transition per state", async () => {
		const root = await tmpRoot("coalesce");
		const counterFile = join(root, "spawns.txt");
		const connection = createConnection("coalesce", root, ["--tools", "2", "--spawn-counter-file", counterFile]);
		connections.push(connection);
		const events = collectEvents(connection);

		const clients = await Promise.all(Array.from({ length: 10 }, () => connection.connect()));
		const listed = await clients[0]?.listTools({}, { timeout: 2000 });

		expect(connection.state).toBe("connected");
		expect(listed?.tools.map((tool) => tool.name)).toEqual(["tool_1", "tool_2"]);
		expect(await readCounter(counterFile)).toBe(1);
		expect(events.state.map((event) => `${event.previousState}->${event.state}`)).toEqual([
			"idle->connecting",
			"connecting->connected",
		]);
		expect(events.tools).toHaveLength(1);
	});

	it("keeps stale slow-start connect results from overwriting a newer reload generation", async () => {
		const root = await tmpRoot("stale");
		const counterFile = join(root, "spawns.txt");
		const pidFile = join(root, "pid.txt");
		await writeFile(pidFile, "");
		// Keep the fixture's successful handshake and connect timeout unreachable.
		// The PID-file watcher below proves the child has spawned before the reload
		// generation is bumped, without racing a scheduler-dependent delay.
		const connection = createConnection(
			"stale",
			root,
			["--tools", "1", "--slow-start", "30000", "--spawn-counter-file", counterFile, "--pid-file", pidFile],
			{ connectTimeoutMs: 60_000 },
		);
		connections.push(connection);
		const events = collectEvents(connection);
		const spawned = waitForPidWrite(pidFile);
		const idle = waitForState(connection, "idle");

		const pending = connection.connect();
		const rejected = expect(pending).rejects.toThrow(/superseded/i);
		const pid = await spawned;
		await connection.bumpGeneration();
		await idle;
		await rejected;

		expect(connection.state).toBe("idle");
		expect(connection.lastError).toBeUndefined();
		expect(await readCounter(counterFile)).toBe(1);
		expect(events.state.map((event) => `${event.previousState}->${event.state}`)).toEqual([
			"idle->connecting",
			"connecting->idle",
		]);
		expect(events.tools).toEqual([]);
		assertProcessDead(pid);
	});

	it.each(["dispose", "disable"] as const)(
		"%s ends an in-flight wedged connect before the connect timeout leaks a fixture process",
		async (stop) => {
			const root = await tmpRoot(`${stop}-pending`);
			const pidFile = join(root, "pid.txt");
			await writeFile(pidFile, "");
			const connection = createConnection(`${stop}-pending`, root, ["--wedge", "--pid-file", pidFile], {
				connectTimeoutMs: 60_000,
			});
			connections.push(connection);
			const spawned = waitForPidWrite(pidFile);
			const disabled = waitForState(connection, "disabled");

			const pending = connection.connect();
			const rejected = expect(pending).rejects.toThrow(/failed during connect|closed|superseded/i);
			const pid = await spawned;
			await connection[stop]();
			const disabledEvent = await disabled;
			await rejected;

			expect(disabledEvent.previousState).toBe("connecting");
			expect(connection.state).toBe("disabled");
			assertProcessDead(pid);
		},
	);

	it("moves failed connects to degraded and retains the last error for status", async () => {
		const root = await tmpRoot("failure");
		const counterFile = join(root, "spawns.txt");
		const connection = createConnection("failure", root, ["--spawn-counter-file", counterFile, "--crash-after", "0"]);
		connections.push(connection);
		const events = collectEvents(connection);

		await expect(connection.connect()).rejects.toThrow(/failure|connect|closed|crash|exited/i);

		expect(connection.state).toBe("degraded");
		expect(connection.lastError).toBeInstanceOf(Error);
		expect(connection.lastError?.message).toMatch(/failure|connect|closed|crash|exited/i);
		// One spawn for the discovery probe, which the exit sends to a fresh process, and one for the legacy
		// handshake; a crashing server is never retried beyond that (senpi#3304).
		expect(await readCounter(counterFile)).toBe(2);
		expect(events.state.map((event) => `${event.previousState}->${event.state}`)).toEqual([
			"idle->connecting",
			"connecting->degraded",
		]);
		expect(events.tools).toEqual([]);
	});

	it("routes the transport close callback through the async guard", async () => {
		const source = await readFile("src/core/extensions/builtin/mcp/connection.ts", "utf8");

		expect(source).toContain("connection.transport.onclose = wrapAsync(");
		expect(source).not.toMatch(/connection\.transport\.onclose\s*=\s*\(\)\s*=>/);
	});

	it("fails fixture startup when the spawn counter cannot be read", async () => {
		const root = await tmpRoot("counter-read-error");
		const counterFile = join(root, "spawns.txt");
		await writeFile(counterFile, "7\n", { mode: 0o200 });
		await chmod(counterFile, 0o200);
		const connection = createConnection("counter-read-error", root, [
			"--tools",
			"1",
			"--spawn-counter-file",
			counterFile,
		]);
		connections.push(connection);

		await expect(connection.connect()).rejects.toThrow(/failed during connect|closed/i);
		await chmod(counterFile, 0o600);

		expect(connection.state).toBe("degraded");
		expect(connection.lastError).toBeInstanceOf(Error);
		expect(await readCounter(counterFile)).toBe(7);
	});

	it("supports explicit degraded, suspended, auth, registration, tools-changed, and disable seams", async () => {
		const root = await tmpRoot("seams");
		const connection = createConnection("seams", root, ["--tools", "1"]);
		connections.push(connection);
		const events = collectEvents(connection);

		connection.markDegraded(new Error("manual close"));
		connection.markSuspended(new Error("manual pause"));
		connection.markNeedsAuth(new Error("login required"));
		connection.markNeedsClientRegistration(new Error("registration required"));
		connection.markToolsChanged();
		connection.markToolsChanged();
		expect(connection.lastError?.message).toBe("registration required");
		await connection.disable();
		await expect(connection.connect()).rejects.toThrow(/disabled/i);

		expect(connection.state).toBe("disabled");
		expect(connection.lastError).toBeUndefined();
		expect(events.state.map((event) => `${event.previousState}->${event.state}`)).toEqual([
			"idle->degraded",
			"degraded->suspended",
			"suspended->needs_auth",
			"needs_auth->needs_client_registration",
			"needs_client_registration->disabled",
		]);
		expect(events.tools).toHaveLength(2);
	});
});

describe("ServerConnection era selection and client identity (audit batch F)", () => {
	it("D-35: connects a legacy stdio server that goes silent after a pre-initialize request by restarting it without a probe", async () => {
		const root = await tmpRoot("deaf");
		const requestLog = join(root, "requests.jsonl");
		const spawns = join(root, "spawns.txt");
		// connectTimeoutMs 2000 bounds the probe window at 500 ms (a quarter of the connect timeout).
		const connection = createConnection("deaf", root, [
			"--deaf-after-early-request",
			"--request-log",
			requestLog,
			"--spawn-counter-file",
			spawns,
		]);
		connections.push(connection);

		const client = await connection.connect();
		const listed = await client.listTools({}, { timeout: 2000 });

		expect(listed.tools.map((tool) => tool.name)).toEqual(["tool_1"]);
		expect(await readCounter(spawns)).toBe(2);
		const methods = (await readRequestLog(requestLog)).map((entry) => entry.method);
		// The fresh process sees initialize first and is never probed again.
		expect(methods.slice(methods.lastIndexOf("server/discover") + 1)).toEqual(["initialize", "tools/list"]);
	});

	it("D-35: per-server protocol 'legacy' never sends server/discover", async () => {
		const root = await tmpRoot("legacy-protocol");
		const requestLog = join(root, "requests.jsonl");
		// Assumed setting: `protocol: "auto" | "legacy" | "2026-07-28"` on the server entry (audit FIX for D-35).
		const legacyProtocol = { connectTimeoutMs: 2000, protocol: "legacy" };
		const connection = createConnection("legacy-protocol", root, ["--request-log", requestLog], legacyProtocol);
		connections.push(connection);

		const client = await connection.connect();
		await client.listTools({}, { timeout: 2000 });

		expect((await readRequestLog(requestLog)).map((entry) => entry.method)).toEqual(["initialize", "tools/list"]);
	});

	it("D-36: a renewed connection reuses the cached era instead of probing the server again", async () => {
		const { connection, script } = await modernHttpConnection("era-cache");
		const discovers: string[] = [];
		script.onRequest = async (request) => {
			if (request.method === "server/discover") discovers.push(request.method);
		};

		await connection.connect();
		await connection.renew();

		expect(connection.state).toBe("connected");
		expect(discovers).toHaveLength(1);
	});

	it("D-37: legacy initialize and modern requests carry the coding-agent package version as clientInfo.version", async () => {
		const root = await tmpRoot("client-info");
		const requestLog = join(root, "requests.jsonl");
		const legacy = createConnection("client-info", root, ["--request-log", requestLog]);
		connections.push(legacy);
		await legacy.connect();
		const initialize = (await readRequestLog(requestLog)).find((entry) => entry.method === "initialize");

		const { connection: modern, script } = await modernHttpConnection("client-info-modern");
		const modernClientInfo: unknown[] = [];
		script.onRequest = async (request) => {
			const meta = request.params?._meta as Record<string, unknown> | undefined;
			modernClientInfo.push(meta?.["io.modelcontextprotocol/clientInfo"]);
		};
		const client = await modern.connect();
		await client.listTools({}, { timeout: 2000 });

		expect(initialize?.clientInfo).toMatchObject({ version: VERSION });
		expect(modernClientInfo.length).toBeGreaterThan(1);
		for (const info of modernClientInfo) expect(info).toMatchObject({ version: VERSION });
	});
});

async function modernHttpConnection(serverName: string): Promise<{ connection: ServerConnection; script: MrtrScript }> {
	const root = await tmpRoot(serverName);
	const script = new MrtrScript([]);
	const server = await startMrtrServer(script);
	cleanupTasks.push(server.close);
	const connection = new ServerConnection({
		config: serverConfig({ type: "http", url: server.url, auth: false }),
		logger: createMcpLogger(serverName, { logDir: root }),
		serverName,
	});
	connections.push(connection);
	return { connection, script };
}

async function readRequestLog(file: string): Promise<Array<{ method: string; clientInfo?: unknown }>> {
	const raw = await readFile(file, "utf8");
	return raw
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as { method: string; clientInfo?: unknown });
}

function createConnection(
	serverName: string,
	logDir: string,
	fixtureArgs: string[],
	configOverrides: Partial<McpServerConfig> = {},
): ServerConnection {
	const fixture = stdioFixtureCommand();
	return new ServerConnection({
		config: serverConfig({ args: [...fixture.args, ...fixtureArgs], command: fixture.command, ...configOverrides }),
		logger: createMcpLogger(serverName, { logDir }),
		serverName,
	});
}

function collectEvents(connection: ServerConnection): {
	state: ServerConnectionStateChangedEvent[];
	tools: ServerConnectionToolsChangedEvent[];
} {
	const state: ServerConnectionStateChangedEvent[] = [];
	const tools: ServerConnectionToolsChangedEvent[] = [];
	connection.onStateChange((event) => {
		state.push(event);
	});
	connection.onToolsChanged((event) => {
		tools.push(event);
	});
	return { state, tools };
}

async function tmpRoot(slug: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), `senpi-mcp-connection-${slug}-`));
	cleanupTasks.push(() => rm(root, { recursive: true, force: true }));
	return root;
}

async function readCounter(file: string): Promise<number> {
	const raw = await readFile(file, "utf8");
	return Number(raw.trim());
}

function waitForPidWrite(file: string): Promise<number> {
	return new Promise<number>((resolve, reject) => {
		const signal = AbortSignal.timeout(10_000);
		const watcher = watch(file, { signal }, () => {
			const raw = readFileSync(file, "utf8").trim();
			if (raw.length === 0) return;
			const pid = Number(raw);
			if (!Number.isInteger(pid) || pid <= 0) {
				watcher.close();
				reject(new Error(`fixture wrote invalid pid: ${raw}`));
				return;
			}
			watcher.close();
			resolve(pid);
		});
		signal.addEventListener("abort", () => reject(new Error(`fixture did not write pid: ${file}`)), { once: true });
	});
}

function waitForState(
	connection: ServerConnection,
	expected: ServerConnectionStateChangedEvent["state"],
): Promise<ServerConnectionStateChangedEvent> {
	return new Promise<ServerConnectionStateChangedEvent>((resolve, reject) => {
		const signal = AbortSignal.timeout(10_000);
		const unsubscribe = connection.onStateChange((event) => {
			if (event.state !== expected) return;
			unsubscribe();
			resolve(event);
		});
		signal.addEventListener(
			"abort",
			() => {
				unsubscribe();
				reject(new Error(`${connection.serverName} did not reach ${expected}`));
			},
			{ once: true },
		);
	});
}

function assertProcessDead(pid: number): void {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if (isNodeErrorCode(error, "ESRCH")) return;
		throw error;
	}
	throw new Error(`fixture process still alive: ${pid}`);
}

function isNodeErrorCode(error: unknown, code: string): error is Error & { code: string } {
	return error instanceof Error && "code" in error && error.code === code;
}

function serverConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
	return {
		args: [],
		connectTimeoutMs: 2000,
		enabled: true,
		exposure: "auto",
		idleTimeoutMin: 10,
		lifecycle: "lazy",
		logLevel: "info",
		requestTimeoutMs: 30_000,
		startupTimeoutMs: 250,
		type: "stdio",
		...overrides,
	};
}
