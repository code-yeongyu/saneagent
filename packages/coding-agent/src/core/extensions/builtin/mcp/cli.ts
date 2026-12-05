import { join } from "node:path";
import { APP_NAME, CONFIG_DIR_NAME } from "../../../../config.ts";
import { openBrowser } from "../../../../utils/open-browser.ts";
import { redactResolvedReferenceValues } from "../../../config-reference-redaction.ts";
import { ProjectTrustStore } from "../../../trust-manager.ts";
import { runAuth, runLogout } from "./auth/commands-auth.ts";
import { McpCliUsageError, type ParsedMcpCliArgs, parseMcpCliArgs, parseMcpCliPairs } from "./cli-args.ts";
import { type McpCliListDeps, runMcpCliList } from "./cli-list.ts";
import { loadMcpConfig } from "./config.ts";
import { addMcpServerEntry, getGlobalMcpConfigPath, hasMcpServerEntry, removeMcpServerEntry } from "./config-edit.ts";
import type { McpServerDeclaration } from "./config-schema.ts";
import { createMcpLogger } from "./log.ts";
import { safeTimer } from "./wrap.ts";

export interface McpCliDeps extends McpCliListDeps {
	readonly openBrowser: (url: URL) => void | Promise<void>;
}

const DEFAULT_LOGIN_TIMEOUT_SECONDS = 300;
const HELP_HINT = `Run "${APP_NAME} mcp help" for usage.`;
const USAGE = `Usage:
  ${APP_NAME} mcp add <server> [options] (--url <url> | -- <command> [args...])
  ${APP_NAME} mcp remove <server> [-l]
  ${APP_NAME} mcp list [--json]
  ${APP_NAME} mcp login <server> [-l] [--timeout <seconds>]
  ${APP_NAME} mcp logout <server> [-l]

Global servers live in <agentDir>/mcp.json; -l, --local uses ${CONFIG_DIR_NAME}/mcp.json in the current project.

add options:
  --env KEY=VALUE                     Environment variable (repeatable, stdio only)
  --cwd <dir>                         Working directory (stdio only)
  --header KEY=VALUE                  HTTP header (repeatable, HTTP only)
  --bearer-token-env-var <NAME>       Send Authorization: Bearer $NAME
  --oauth-client-id <id>              Pre-registered OAuth client id
  --oauth-client-secret-env <NAME>    OAuth client secret read from $NAME
  --oauth-callback-port <port>        Fixed loopback callback port
  --oauth-client-name <name>          Client name sent on dynamic registration
  --oauth-client-registration <mode>  auto, dcr or cimd
  --exposure <mode>                   auto, direct, search or proxy
  --description <text>                What the server offers`;

const ADD_OPTIONS = {
	local: "flag",
	url: "value",
	env: "list",
	cwd: "value",
	header: "list",
	"bearer-token-env-var": "value",
	"oauth-client-id": "value",
	"oauth-client-secret": "value",
	"oauth-client-secret-env": "value",
	"oauth-callback-port": "value",
	"oauth-client-name": "value",
	"oauth-client-registration": "value",
	exposure: "value",
	description: "value",
} as const;

/** The process entry: real output streams, browser, environment and the saved trust decision (never a prompt). */
export function runMcpCliProcess(args: readonly string[], cwd: string, agentDir: string): Promise<number> {
	return runMcpCli(args, {
		agentDir,
		cwd,
		env: process.env,
		error: (line) => console.error(line),
		log: (line) => console.log(line),
		openBrowser: (url) => openBrowser(url.toString()),
		projectTrusted: new ProjectTrustStore(agentDir).get(cwd) === true,
	});
}

/** `senpi mcp ...` from a shell; resolves to the process exit code. */
export async function runMcpCli(args: readonly string[], deps: McpCliDeps): Promise<number> {
	const [command = "help", ...rest] = args;
	try {
		switch (command) {
			case "help":
			case "--help":
			case "-h":
				deps.log(USAGE);
				return 0;
			case "add":
				return add(parseMcpCliArgs(rest, ADD_OPTIONS), deps);
			case "remove":
				return remove(parseMcpCliArgs(rest, { local: "flag" }), deps);
			case "list":
				return await list(parseMcpCliArgs(rest, { json: "flag" }), deps);
			case "login":
				return await login(parseMcpCliArgs(rest, { local: "flag", timeout: "value" }), deps);
			case "logout":
				return await logout(parseMcpCliArgs(rest, { local: "flag" }), deps);
			default:
				throw new McpCliUsageError(`Unknown mcp command "${command}".`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		deps.error(
			redactResolvedReferenceValues(error instanceof McpCliUsageError ? `${message}\n${HELP_HINT}` : message),
		);
		return 1;
	}
}

function configPath(parsed: ParsedMcpCliArgs, deps: McpCliDeps): string {
	return parsed.flags.has("local")
		? join(deps.cwd, CONFIG_DIR_NAME, "mcp.json")
		: getGlobalMcpConfigPath(deps.agentDir);
}

function singleName(parsed: ParsedMcpCliArgs, usage: string): string {
	const [name, extra] = parsed.positionals;
	if (name === undefined || extra !== undefined) throw new McpCliUsageError(`Usage: ${APP_NAME} mcp ${usage}`);
	return name;
}

function add(parsed: ParsedMcpCliArgs, deps: McpCliDeps): number {
	const name = singleName(parsed, "add <server> [options] (--url <url> | -- <command> [args...])");
	if (parsed.values.has("oauth-client-secret")) {
		throw new McpCliUsageError("--oauth-client-secret is not supported; use --oauth-client-secret-env <NAME>.");
	}
	const path = configPath(parsed, deps);
	addMcpServerEntry(path, name, buildEntry(parsed));
	deps.log(`Added MCP server "${name}" to ${path}.`);
	return 0;
}

function buildEntry(parsed: ParsedMcpCliArgs): McpServerDeclaration {
	const url = parsed.values.get("url");
	const [command, ...args] = parsed.rest;
	if ((url === undefined) === (command === undefined)) {
		throw new McpCliUsageError("Give either --url <url> or -- <command> [args...].");
	}
	const stdioOnly = ["env", "cwd"].filter((option) => parsed.values.has(option) || parsed.lists.has(option));
	const httpOnly = ["header"].filter((option) => parsed.lists.has(option));
	const misplaced = url === undefined ? httpOnly[0] : stdioOnly[0];
	if (misplaced !== undefined) {
		throw new McpCliUsageError(
			`--${misplaced} only applies to ${url === undefined ? "HTTP servers (--url)" : "stdio servers"}.`,
		);
	}
	const endpoint: McpServerDeclaration =
		url === undefined
			? { command, args, env: parseMcpCliPairs("env", parsed.lists.get("env")), cwd: parsed.values.get("cwd") }
			: { url, headers: parseMcpCliPairs("header", parsed.lists.get("header")) };
	return withoutUndefined({
		...endpoint,
		bearerTokenEnv: parsed.values.get("bearer-token-env-var"),
		exposure: parsed.values.get("exposure") as McpServerDeclaration["exposure"],
		description: parsed.values.get("description"),
		oauth: buildOAuth(parsed),
	});
}

function buildOAuth(parsed: ParsedMcpCliArgs): McpServerDeclaration["oauth"] {
	const port = parsed.values.get("oauth-callback-port");
	const secretEnv = parsed.values.get("oauth-client-secret-env");
	const oauth = withoutUndefined({
		clientId: parsed.values.get("oauth-client-id"),
		clientSecret: secretEnv === undefined ? undefined : { $env: secretEnv },
		callbackPort: port === undefined ? undefined : Number(port),
		clientName: parsed.values.get("oauth-client-name"),
		clientRegistration: parsed.values.get("oauth-client-registration"),
	});
	return Object.keys(oauth).length === 0 ? undefined : (oauth as McpServerDeclaration["oauth"]);
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function remove(parsed: ParsedMcpCliArgs, deps: McpCliDeps): number {
	const name = singleName(parsed, "remove <server> [-l]");
	const path = configPath(parsed, deps);
	if (removeMcpServerEntry(path, name)) {
		deps.log(`Removed MCP server "${name}" from ${path}.`);
		return 0;
	}
	const other = parsed.flags.has("local")
		? getGlobalMcpConfigPath(deps.agentDir)
		: join(deps.cwd, CONFIG_DIR_NAME, "mcp.json");
	const hint = hasMcpServerEntry(other, name)
		? ` It is defined in ${other}; ${parsed.flags.has("local") ? "omit" : "add"} -l.`
		: "";
	deps.error(`MCP server "${name}" is not in ${path}.${hint}`);
	return 1;
}

async function list(parsed: ParsedMcpCliArgs, deps: McpCliDeps): Promise<number> {
	if (parsed.positionals.length > 0) throw new McpCliUsageError(`Usage: ${APP_NAME} mcp list [--json]`);
	return runMcpCliList(parsed.flags.has("json"), deps);
}

function authTarget(parsed: ParsedMcpCliArgs, deps: McpCliDeps, usage: string) {
	const name = singleName(parsed, usage);
	const config = loadMcpConfig({
		agentDir: deps.agentDir,
		cwd: deps.cwd,
		env: deps.env,
		projectTrusted: deps.projectTrusted,
	});
	const server = config.servers[name];
	if (server?.config === undefined) throw new Error(`Unknown MCP server: ${name}`);
	if (parsed.flags.has("local") && server.source !== "project") {
		throw new Error(`MCP server "${name}" is defined in ${server.sourcePath}, not in the project; omit -l.`);
	}
	return {
		agentDir: deps.agentDir,
		callbackUrl: config.settings.oauthCallbackUrl,
		config: server.config,
		env: deps.env,
		hasUI: true,
		logger: createMcpLogger(name),
		onReconnect: async () => undefined,
		openBrowser: deps.openBrowser,
		pending: new Map(),
		serverName: name,
	};
}

async function login(parsed: ParsedMcpCliArgs, deps: McpCliDeps): Promise<number> {
	const timeoutSeconds = Number(parsed.values.get("timeout") ?? DEFAULT_LOGIN_TIMEOUT_SECONDS);
	if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
		throw new McpCliUsageError("--timeout must be a positive number of seconds.");
	}
	let failed = false;
	const target = authTarget(parsed, deps, "login <server> [-l] [--timeout <seconds>]");
	const flow = runAuth({
		...target,
		notify: (message, type) => {
			if (type === "error") failed = true;
			(type === "error" || type === "warning" ? deps.error : deps.log)(message);
		},
	});
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<"timeout">((resolve) => {
		timer = safeTimer("cli.login.timeout", timeoutSeconds * 1000, () => resolve("timeout"), {
			logger: target.logger,
		});
	});
	try {
		if ((await Promise.race([flow, expired])) === "timeout") {
			deps.error(`MCP server ${target.serverName} sign-in timed out after ${timeoutSeconds}s.`);
			return 1;
		}
	} finally {
		clearTimeout(timer);
	}
	return failed ? 1 : 0;
}

async function logout(parsed: ParsedMcpCliArgs, deps: McpCliDeps): Promise<number> {
	const target = authTarget(parsed, deps, "logout <server> [-l]");
	await runLogout({ ...target, notify: (message) => deps.log(message) });
	return 0;
}
