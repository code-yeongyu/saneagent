// `senpi mcp add|remove|list|login|logout` (audit D-58): the shell command's exit codes and file writes are a CLI
// contract shared with pi, so they are asserted through `runMcpCli` and, once, through the real CLI entry.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { type McpCliDeps, runMcpCli } from "../../src/core/extensions/builtin/mcp/cli.ts";
import { loadMcpConfig } from "../../src/core/extensions/builtin/mcp/config.ts";
import { getMcpService, resetMcpServiceForTests } from "../../src/core/extensions/builtin/mcp/service.ts";
import { cleanups, followAuthorize, idp } from "./fixtures/oauth-headless-harness.ts";
import { cleanupRoots, makeRoot, setConfig, stdioServer, type TestRoot } from "./fixtures/service-lifecycle.ts";

const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const resolver = new URL("../../src/experimental/source-resolver.ts", import.meta.url).href;
const cleanupTasks: Array<() => Promise<void>> = [];
const MISSING_COMMAND = { command: "/nonexistent/senpi-mcp-missing-server", connectTimeoutMs: 2000 };

beforeEach(() => {
	resetMcpServiceForTests();
});

afterEach(async () => {
	vi.useRealTimers();
	await getMcpService().dispose("quit");
	resetMcpServiceForTests();
	await cleanupRoots(cleanupTasks);
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface Recorded {
	readonly deps: McpCliDeps;
	readonly stdout: string[];
	readonly stderr: string[];
	readonly browsed: URL[];
}

function cliDeps(root: TestRoot, openBrowser: (url: URL) => void | Promise<void> = () => undefined): Recorded {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const browsed: URL[] = [];
	return {
		deps: {
			agentDir: root.agentDir,
			cwd: root.cwd,
			env: { PATH: process.env.PATH },
			error: (line) => stderr.push(line),
			log: (line) => stdout.push(line),
			openBrowser: async (url) => {
				browsed.push(url);
				await openBrowser(url);
			},
			projectTrusted: false,
		},
		stdout,
		stderr,
		browsed,
	};
}

function globalServers(root: TestRoot): Record<string, unknown> {
	return (JSON.parse(readFileSync(join(root.agentDir, "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> })
		.mcpServers;
}

describe("senpi mcp CLI", () => {
	it("prints the list document and exits 1 from the real CLI entry when a server fails to connect", async () => {
		const root = makeRoot("cli-entry", cleanupTasks);
		setConfig(root, { ok: stdioServer(["--tools", "1"]), broken: MISSING_COMMAND });
		mkdirSync(root.cwd, { recursive: true });
		const child = spawn(process.execPath, ["--import", resolver, cli, "mcp", "list", "--json"], {
			cwd: root.cwd,
			env: {
				PATH: process.env.PATH,
				HOME: root.cwd,
				TMPDIR: process.env.TMPDIR,
				SENPI_CODING_AGENT_DIR: root.agentDir,
				SENPI_RUNTIME: "node",
				PI_OFFLINE: "1",
				PI_SKIP_RUNTIME_NOTICE: "1",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		const [code] = (await Promise.race([
			once(child, "close"),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("senpi mcp list did not exit")), 60_000)),
		])) as [number | null];

		const report = JSON.parse(stdout) as {
			servers: { name: string; state: string; tools?: number; error?: string }[];
		};
		expect(report.servers.find((row) => row.name === "ok")).toMatchObject({ state: "connected", tools: 1 });
		expect(report.servers.find((row) => row.name === "broken")?.error).toEqual(expect.any(String));
		expect(code).toBe(1);
	});

	it("exits 0 from list when every enabled server connects", async () => {
		const root = makeRoot("cli-list-ok", cleanupTasks);
		setConfig(root, { ok: stdioServer(["--tools", "2"]) });
		const recorded = cliDeps(root);

		const code = await runMcpCli(["list", "--json"], recorded.deps);

		const report = JSON.parse(recorded.stdout.join("\n")) as { servers: unknown[]; errors: string[] };
		expect(report.servers).toEqual([expect.objectContaining({ name: "ok", state: "connected", tools: 2 })]);
		expect(code).toBe(0);
	});

	it("adds a stdio server once and refuses the same name again without touching the file", async () => {
		const root = makeRoot("cli-add", cleanupTasks);
		const recorded = cliDeps(root);

		expect(await runMcpCli(["add", "fs", "--", "node", "s.js", "--flag"], recorded.deps)).toBe(0);
		const written = readFileSync(join(root.agentDir, "mcp.json"), "utf8");
		expect(globalServers(root).fs).toEqual({ command: "node", args: ["s.js", "--flag"] });

		expect(await runMcpCli(["add", "fs", "--", "node", "other.js"], recorded.deps)).toBe(1);
		expect(readFileSync(join(root.agentDir, "mcp.json"), "utf8")).toBe(written);
	});

	it("writes every --oauth-* flag to the entry and the loader reads it back", async () => {
		const root = makeRoot("cli-add-oauth", cleanupTasks);
		const recorded = cliDeps(root);

		const code = await runMcpCli(
			[
				"add",
				"docs",
				"--url",
				"https://docs.example/mcp",
				"--oauth-client-id",
				"client-1",
				"--oauth-client-secret-env",
				"DOCS_SECRET",
				"--oauth-callback-port",
				"8765",
				"--oauth-client-name",
				"Claude Code",
				"--oauth-client-registration",
				"dcr",
			],
			recorded.deps,
		);

		const oauth = {
			clientId: "client-1",
			clientSecret: { $env: "DOCS_SECRET" },
			callbackPort: 8765,
			clientName: "Claude Code",
			clientRegistration: "dcr",
		};
		expect(code).toBe(0);
		expect(globalServers(root).docs).toEqual({ url: "https://docs.example/mcp", oauth });
		const loaded = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: false });
		expect(loaded.servers.docs).toMatchObject({ state: "enabled", config: { oauth } });
	});

	it("refuses a literal client secret and writes nothing", async () => {
		const root = makeRoot("cli-secret", cleanupTasks);
		const recorded = cliDeps(root);

		const code = await runMcpCli(
			["add", "x", "--url", "https://x.example/mcp", "--oauth-client-secret", "s"],
			recorded.deps,
		);

		expect(code).toBe(1);
		expect(() => readFileSync(join(root.agentDir, "mcp.json"), "utf8")).toThrow();
	});

	it("exits 1 when removing a server that is not configured", async () => {
		const root = makeRoot("cli-remove", cleanupTasks);
		expect(await runMcpCli(["remove", "nope"], cliDeps(root).deps)).toBe(1);
	});

	it("signs in through the browser redirect and stores tokens", async () => {
		const fixture = await idp();
		const root = makeRoot("cli-login", cleanupTasks);
		setConfig(root, { srv: { url: fixture.mcpUrl } });
		const recorded = cliDeps(root, async (url) => {
			await fetch(await followAuthorize(url.toString()));
		});

		const code = await runMcpCli(["login", "srv", "--timeout", "5"], recorded.deps);

		expect(code).toBe(0);
		const store = new McpTokenStore({ agentDir: root.agentDir, serverName: "srv", serverUrl: fixture.mcpUrl });
		expect(store.read()?.accessToken).toEqual(expect.any(String));
	});

	it("exits 1 when the sign-in is not completed before the timeout", async () => {
		const fixture = await idp();
		const root = makeRoot("cli-login-timeout", cleanupTasks);
		setConfig(root, { srv: { url: fixture.mcpUrl } });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let browserOpened!: () => void;
		const opened = new Promise<void>((resolve) => {
			browserOpened = resolve;
		});
		const recorded = cliDeps(root, () => browserOpened());

		const login = runMcpCli(["login", "srv", "--timeout", "5"], recorded.deps);
		await opened;
		await vi.advanceTimersByTimeAsync(5000);

		expect(await login).toBe(1);
	});
});
