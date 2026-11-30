// Server logging notifications (todo 42): RFC-5424 levels fold onto the
// logger's four methods, config logLevel filters below-threshold messages,
// and a 10/s token bucket absorbs floods without losing steady-state flow.
// (Tool-call progress → onUpdate is W4 behavior, covered by the tier-B and
// register tests plus the real-surface driver.)

import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { subscribeMcpServerLogging } from "../../src/core/extensions/builtin/mcp/logging.ts";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { type FixtureRequest, MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";
import { attach, capturingPi, mcpRoot } from "./fixtures/register-call.ts";
import { cleanupRoots, setConfig, stdioServer } from "./fixtures/service-lifecycle.ts";

const cleanupTasks: Array<() => Promise<void>> = [];
beforeEach(() => {
	resetMcpServiceForTests();
});
afterEach(async () => {
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
});

type Handler = (notification: { params: { level: string; data: unknown; logger?: string } }) => void;

function harness(options: { logLevel?: string; now?: () => number } = {}) {
	let handler: Handler = () => undefined;
	const client = { setNotificationHandler: (_schema: unknown, callback: Handler) => (handler = callback) };
	const lines: string[] = [];
	const logger = {
		debug: (message: string) => lines.push(`debug ${message}`),
		error: (message: string) => lines.push(`error ${message}`),
		info: (message: string) => lines.push(`info ${message}`),
		warn: (message: string) => lines.push(`warn ${message}`),
	};
	subscribeMcpServerLogging(client as never, { logger: logger as never, ...options });
	return {
		emit: (level: string, data: unknown, name?: string) => handler({ params: { data, level, logger: name } }),
		lines,
	};
}

describe("mcp server logging", () => {
	it("maps RFC-5424 levels onto logger methods with server logger names", () => {
		const { emit, lines } = harness();
		emit("debug", "d");
		emit("notice", "n", "sub");
		emit("warning", "w");
		emit("critical", "c");
		expect(lines).toEqual(["debug [server] d", "info [server:sub] n", "warn [server] w", "error [server] c"]);
	});

	it("filters below the configured logLevel", () => {
		const { emit, lines } = harness({ logLevel: "warning" });
		emit("debug", "hidden");
		emit("info", "hidden");
		emit("error", "kept");
		expect(lines).toEqual(["error [server] kept"]);
	});

	it("rate-limits a flood without losing steady-state messages", () => {
		let clock = 0;
		const { emit, lines } = harness({ now: () => clock });
		for (let i = 0; i < 100; i += 1) emit("info", `burst-${i}`);
		expect(lines.length).toBe(10);
		// A second later the bucket refills: the next message lands.
		clock = 1000;
		emit("info", "after-burst");
		expect(lines.at(-1)).toBe("info [server] after-burst");
	});
});

// D-49: the configured logLevel is the level requested from the server, not only a local filter.
describe("mcp server log level request", () => {
	async function legacySetLevelRequests(slug: string, extraArgs: string[]) {
		const root = mcpRoot(slug, cleanupTasks);
		const requestLog = join(root.agentDir, "requests.jsonl");
		setConfig(root, {
			fx: { ...stdioServer(["--tools", "1", "--request-log", requestLog, ...extraArgs]), logLevel: "debug" },
		});
		await attach(root, capturingPi());
		expect(await getMcpService().whenAttachSettled(10_000)).toBe("settled");
		return readFileSync(requestLog, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> })
			.filter((request) => request.method === "logging/setLevel");
	}

	it("sends logging/setLevel to a legacy server that declares logging", async () => {
		expect(await legacySetLevelRequests("log-level-legacy", [])).toEqual([
			{ method: "logging/setLevel", params: { level: "debug" } },
		]);
	});

	it("sends no logging/setLevel to a legacy server without the logging capability", async () => {
		expect(await legacySetLevelRequests("log-level-legacy-none", ["--no-logging"])).toEqual([]);
	});

	async function modernConnection(capabilities: Record<string, unknown>) {
		const script = new MrtrScript([]);
		script.capabilities = capabilities;
		const seen: FixtureRequest[] = [];
		script.onRequest = async (request) => {
			seen.push(request);
		};
		script.notifications.push({
			jsonrpc: "2.0",
			method: "notifications/message",
			params: { level: "warning", logger: "fixture", data: "OPEN_SERVER_LOG_MARKER" },
		});
		const server = await startMrtrServer(script, true);
		const logDir = await mkdtemp(join(tmpdir(), "mcp-log-level-"));
		const logger = createMcpLogger("fixture", { logDir });
		const connection = new ServerConnection({
			serverName: "fixture",
			config: normalizeServer({ type: "http", url: server.url, auth: false, logLevel: "warning" }),
			logger,
		});
		cleanupTasks.push(async () => {
			await connection.dispose();
			await server.close();
			await rm(logDir, { recursive: true, force: true });
		});
		await connection.connect();
		await connection.client.listTools();
		await connection.client.callTool({ name: "fixture" });
		return { seen, script, logger };
	}

	it("carries the log level in each modern request's _meta and never sends logging/setLevel", async () => {
		const { seen, script, logger } = await modernConnection({ tools: {}, resources: {}, prompts: {}, logging: {} });
		const operations = seen.filter((request) => request.method === "tools/list" || request.method === "tools/call");
		expect(operations.map((request) => request.method)).toEqual(expect.arrayContaining(["tools/list", "tools/call"]));
		for (const request of operations)
			expect(request.params?._meta).toMatchObject({ "io.modelcontextprotocol/logLevel": "warning" });
		expect(script.methodLog).not.toContain("logging/setLevel");
		// D-26: an open operation's server log reaches the server logger with its text.
		expect(logger.getRingBuffer().join("\n")).toContain("OPEN_SERVER_LOG_MARKER");
	});

	it("sends no log level to a modern server without the logging capability", async () => {
		const { seen } = await modernConnection({ tools: {}, resources: {}, prompts: {} });
		for (const request of seen)
			expect(request.params?._meta).not.toHaveProperty(["io.modelcontextprotocol/logLevel"]);
	});
});
