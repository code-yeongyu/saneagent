import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadMcpConfig, visitSpawnableMcpServers } from "../../src/core/extensions/builtin/mcp/config.ts";
import { makeRoot, writeJson, writeRaw } from "./config-test-helpers.ts";

const PROJECT_COMMAND_EXPR = "$" + "{PROJECT_COMMAND}";
const MISSING_COMMAND_EXPR = "$" + "{MISSING_COMMAND}";
const EMPTY_COMMAND_DEFAULT_EXPR = "$" + "{EMPTY_COMMAND:-}";
const MISSING_URL_EXPR = "$" + "{MISSING_URL}";
const EMPTY_URL_DEFAULT_EXPR = "$" + "{EMPTY_URL:-}";

describe("mcp config security boundaries", () => {
	// Security + config contract (audit D-57): nothing in config is executed; only a whole-value '!' in env or headers
	// is refused, for that entry alone, and the refusal never echoes the value.
	it("loads a literal $( argument as written", () => {
		const root = makeRoot();
		writeJson(join(root.agentDir, "mcp.json"), {
			mcpServers: { a: { command: "sh", args: ["-c", "echo $(date)"] } },
		});

		const result = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: true });

		expect(result.servers.a).toMatchObject({ state: "enabled", config: { args: ["-c", "echo $(date)"] } });
	});

	it("marks only an entry with a '!' header invalid, without echoing or running it", () => {
		const root = makeRoot();
		const marker = join(root.cwd, "bang-ran");
		writeJson(join(root.agentDir, "mcp.json"), {
			mcpServers: {
				a: { command: "node" },
				b: { url: "https://x.example/mcp", headers: { Authorization: `!echo Bearer x > ${marker}` } },
			},
		});

		const result = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: true });

		expect(result.servers.a).toMatchObject({ state: "enabled" });
		expect(result.servers.b).toMatchObject({ state: "invalid" });
		expect(result.diagnostics).toEqual([expect.stringContaining("b.headers.Authorization")]);
		expect(result.diagnostics[0]).not.toContain("echo");
		expect(existsSync(marker)).toBe(false);
	});

	it.each([
		{ name: "missingCommand", server: {}, env: undefined, field: "command: Required for enabled stdio server" },
		{ name: "missingUrl", server: { type: "http" }, env: undefined, field: "url: Required for enabled http server" },
		{
			name: "emptyAfterEnv",
			server: { command: MISSING_COMMAND_EXPR },
			env: {},
			field: "command: Required for enabled stdio server",
		},
		{
			name: "emptyDefault",
			server: { command: EMPTY_COMMAND_DEFAULT_EXPR },
			env: {},
			field: "command: Required for enabled stdio server",
		},
		{
			name: "emptyAfterEnv",
			server: { type: "http", url: MISSING_URL_EXPR },
			env: {},
			field: "url: Required for enabled http server",
		},
		{
			name: "emptyDefault",
			server: { type: "http", url: EMPTY_URL_DEFAULT_EXPR },
			env: {},
			field: "url: Required for enabled http server",
		},
	])("marks enabled server $name $server without a usable endpoint invalid", ({ name, server, env, field }) => {
		const root = makeRoot();
		writeJson(join(root.agentDir, "mcp.json"), { mcpServers: { [name]: server } });

		const result = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, env, projectTrusted: true });

		expect(result.servers[name]).toMatchObject({ state: "invalid", problem: `mcpServers.${name}.${field}` });
	});

	it("allows disabled placeholder servers without command or url", () => {
		const root = makeRoot();
		writeJson(join(root.agentDir, "mcp.json"), {
			mcpServers: { disabled: { enabled: false } },
		});

		const result = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: true });

		expect(result.servers.disabled).toMatchObject({ source: "global", state: "disabled" });
	});

	it("blocks untrusted project servers before interpolation and spawn", () => {
		const root = makeRoot();
		writeJson(join(root.agentDir, "mcp.json"), {
			mcpServers: { globalOnly: { command: "global" } },
		});
		writeJson(join(root.cwd, ".senpi", "mcp.json"), {
			mcpServers: { projectOnly: { command: PROJECT_COMMAND_EXPR } },
		});
		const spawn = vi.fn();

		const result = loadMcpConfig({
			agentDir: root.agentDir,
			cwd: root.cwd,
			env: { PROJECT_COMMAND: "must-not-interpolate" },
			projectTrusted: false,
		});
		visitSpawnableMcpServers(result, spawn);

		expect(result.servers.globalOnly).toMatchObject({ source: "global", state: "enabled" });
		expect(result.servers.projectOnly).toMatchObject({ source: "project", state: "untrusted" });
		expect(result.servers.projectOnly.config).toBeUndefined();
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(spawn).toHaveBeenCalledWith("globalOnly", result.servers.globalOnly);
	});

	it("does not let untrusted project or imported configs shadow trusted global servers", () => {
		const root = makeRoot();
		writeJson(join(root.agentDir, "mcp.json"), {
			settings: { importConfigs: ["claude"] },
			mcpServers: { x: { command: "global-x" } },
		});
		writeJson(join(root.cwd, ".mcp.json"), {
			mcpServers: { x: { command: "claude-x" }, claudeOnly: { command: "claude-only" } },
		});
		writeJson(join(root.cwd, ".senpi", "mcp.json"), {
			mcpServers: { x: { command: "project-x" }, projectOnly: { command: "project-only" } },
		});
		const spawn = vi.fn();

		const result = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: false });
		visitSpawnableMcpServers(result, spawn);

		expect(result.servers.x).toMatchObject({
			source: "global",
			state: "enabled",
			config: { command: "global-x" },
		});
		expect(result.servers.claudeOnly).toMatchObject({ source: "claude", state: "untrusted" });
		expect(result.servers.projectOnly).toMatchObject({ source: "project", state: "untrusted" });
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(spawn).toHaveBeenCalledWith("x", result.servers.x);
	});

	it("reports malformed untrusted project config without aborting trusted global config", () => {
		const root = makeRoot();
		writeJson(join(root.agentDir, "mcp.json"), {
			mcpServers: { globalOnly: { command: "global" } },
		});
		writeRaw(join(root.cwd, ".senpi", "mcp.json"), "{");
		const spawn = vi.fn();

		const result = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, projectTrusted: false });
		visitSpawnableMcpServers(result, spawn);

		expect(result.servers.globalOnly).toMatchObject({ source: "global", state: "enabled" });
		expect(result.diagnostics).toEqual([
			expect.stringMatching(/Blocked untrusted MCP config at .*\.senpi\/mcp\.json: invalid JSON/i),
		]);
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(spawn).toHaveBeenCalledWith("globalOnly", result.servers.globalOnly);
	});

	it("loads project servers when project trust is active", () => {
		const root = makeRoot();
		writeJson(join(root.agentDir, "mcp.json"), {
			mcpServers: { globalOnly: { command: "global" } },
		});
		writeJson(join(root.cwd, ".senpi", "mcp.json"), {
			mcpServers: { projectOnly: { command: PROJECT_COMMAND_EXPR } },
		});

		const result = loadMcpConfig({
			agentDir: root.agentDir,
			cwd: root.cwd,
			env: { PROJECT_COMMAND: "trusted-command" },
			projectTrusted: true,
		});

		expect(result.servers.projectOnly).toMatchObject({
			source: "project",
			state: "enabled",
			config: { command: "trusted-command" },
		});
	});
});
