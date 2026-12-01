import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../../../config.ts";
import {
	type McpServerOverride,
	type ParsedMcpConfigFile,
	type ParsedMcpEntry,
	parseMcpConfigFile,
} from "./config-entries.ts";
import { McpConfigValidationError } from "./config-error.ts";
import { hashConfig } from "./config-identity.ts";
import { normalizeServer } from "./config-normalize.ts";
import { rememberMcpReferenceOrigins } from "./config-references.ts";
import {
	defaultSettings,
	type LoadMcpConfigOptions,
	type McpServerSource,
	type McpSettings,
	type RawConfig,
	type ResolvedMcpConfig,
	type ResolvedMcpServer,
} from "./config-schema.ts";
import { inheritMcpSharingScope } from "./sharing-policy.ts";

export { McpConfigValidationError } from "./config-error.ts";
export { mergeExtensionMcpServers, resolveExtensionMcpServer } from "./config-extension.ts";
export { hashConfig } from "./config-identity.ts";
export { interpolateValue } from "./config-interpolation.ts";
export { normalizeServer } from "./config-normalize.ts";

interface JsonReadResult {
	raw: unknown;
	diagnostic?: string;
}

interface SourceOrigin {
	readonly source: McpServerSource;
	readonly sourcePath: string;
	readonly agentDir: string;
}

const trustedEnv = process.env as Record<string, string | undefined>;

export function loadMcpConfig(options: LoadMcpConfigOptions): ResolvedMcpConfig {
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? trustedEnv;
	const globalPath = join(agentDir, "mcp.json");
	const projectPath = join(options.cwd, CONFIG_DIR_NAME, "mcp.json");
	const claudePath = join(options.cwd, ".mcp.json");
	const globalFile = readTrustedFile(globalPath, env, readConfigJson(globalPath, true).raw, "global");
	const projectRead = readConfigJson(projectPath, options.projectTrusted);
	const projectShape = options.projectTrusted ? parseMcpConfigFile(projectRead.raw, { source: "project" }) : undefined;
	const shouldImportClaude = mergeSettings([globalFile, projectShape]).importConfigs?.includes("claude") === true;
	const claudeRead = shouldImportClaude ? readConfigJson(claudePath, options.projectTrusted) : { raw: undefined };
	const sources = [
		{ file: globalFile, path: globalPath, raw: undefined, source: "global" as const, trusted: true },
		{
			file:
				options.projectTrusted && shouldImportClaude
					? readTrustedFile(claudePath, env, claudeRead.raw, "claude")
					: undefined,
			path: claudePath,
			raw: claudeRead.raw,
			source: "claude" as const,
			trusted: options.projectTrusted,
		},
		{
			file: options.projectTrusted ? readTrustedFile(projectPath, env, projectRead.raw, "project") : undefined,
			path: projectPath,
			raw: projectRead.raw,
			source: "project" as const,
			trusted: options.projectTrusted,
		},
	];
	const result: ResolvedMcpConfig = {
		diagnostics: [],
		servers: {},
		settings: { ...defaultSettings, ...mergeSettings(sources.map((item) => item.file)) },
	};
	for (const diagnostic of [projectRead.diagnostic, claudeRead.diagnostic]) {
		if (diagnostic) result.diagnostics.push(diagnostic);
	}

	for (const item of sources) {
		if (item.trusted && item.file) {
			for (const diagnostic of item.file.diagnostics)
				result.diagnostics.push(`MCP config ${item.path}: ${diagnostic}`);
			addTrustedServers(result, item.file.entries, { source: item.source, sourcePath: item.path, agentDir });
			continue;
		}
		if (!item.trusted) addUntrustedServers(result, readServerNames(item.raw), item.source, item.path);
	}
	return result;
}

export function visitSpawnableMcpServers(
	config: ResolvedMcpConfig,
	visit: (name: string, server: ResolvedMcpServer) => void,
): void {
	for (const [name, server] of Object.entries(config.servers)) {
		if (server.state === "enabled") {
			visit(name, server);
		}
	}
}

function readTrustedFile(
	path: string,
	env: Record<string, string | undefined>,
	raw: unknown,
	source: McpServerSource,
): ParsedMcpConfigFile | undefined {
	const file = parseMcpConfigFile(raw, { source, env });
	const servers: NonNullable<RawConfig["mcpServers"]> = {};
	for (const [name, entry] of Object.entries(file?.entries ?? {}))
		if (entry.kind === "server") servers[name] = entry.server;
	rememberMcpReferenceOrigins(servers, path);
	return file;
}

/**
 * Throws `McpConfigValidationError` when the loader could not use `raw` as the trusted file at `path`: a file it
 * rejects, or an entry it would mark invalid or ignore. A candidate is checked with the loader's own steps before
 * anything writes it (senpi#6485).
 */
export function assertLoadableMcpConfig(raw: unknown, path: string, env = trustedEnv): void {
	const file = parseMcpConfigFile(raw, { source: "project", env });
	for (const [name, entry] of Object.entries(file?.entries ?? {})) {
		if (entry.kind === "invalid" || entry.kind === "ignored-override") {
			throw new McpConfigValidationError(`Invalid MCP config at ${path}: server '${name}': ${entry.problem}`);
		}
	}
}

function readConfigJson(path: string, trusted: boolean): JsonReadResult {
	if (!existsSync(path)) return { raw: undefined };
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
		return { raw };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		if (trusted) throw new McpConfigValidationError(`Invalid MCP config at ${path}: ${reason}`);
		return { raw: undefined, diagnostic: `Blocked untrusted MCP config at ${path}: invalid JSON (${reason})` };
	}
}

function mergeSettings(files: readonly (ParsedMcpConfigFile | undefined)[]): Partial<McpSettings> {
	return Object.assign({}, ...files.map((file) => file?.settings ?? {}));
}

function addTrustedServers(
	result: ResolvedMcpConfig,
	entries: Readonly<Record<string, ParsedMcpEntry>>,
	origin: SourceOrigin,
): void {
	for (const [name, entry] of Object.entries(entries)) {
		if (entry.kind === "invalid") {
			addInvalidServer(result, { name, ...origin, problem: entry.problem });
			continue;
		}
		if (entry.kind === "ignored-override") {
			result.diagnostics.push(`MCP server '${name}' in ${origin.sourcePath}: ${entry.problem}; override ignored`);
			continue;
		}
		if (entry.kind === "override") {
			applyOverride(result, name, entry.fields, origin);
			continue;
		}
		const server = entry.server;
		const config = normalizeServer(server);
		inheritMcpSharingScope(server, config);
		result.servers[name] = {
			config,
			configHash: hashConfig(config, origin.agentDir),
			name,
			source: origin.source,
			sourcePath: origin.sourcePath,
			state: config.enabled ? "enabled" : "disabled",
			transport: config.type,
		};
	}
}

/** D-56: an endpoint-less project entry changes only exposure fields; source and credentials stay the base entry's. */
function applyOverride(result: ResolvedMcpConfig, name: string, fields: McpServerOverride, origin: SourceOrigin): void {
	const base = result.servers[name];
	if (base?.config === undefined) {
		result.diagnostics.push(
			`MCP server '${name}' in ${origin.sourcePath}: overrides a server no other trusted file defines; ignored`,
		);
		return;
	}
	const config = { ...base.config, ...fields };
	inheritMcpSharingScope(base.config, config);
	result.servers[name] = {
		...base,
		config,
		configHash: hashConfig(config, origin.agentDir),
		overridePath: origin.sourcePath,
		state: config.enabled ? "enabled" : "disabled",
	};
}

/** X-7: an entry that can never connect is kept, never spawned, and reported once in the diagnostics. */
function addInvalidServer(
	result: ResolvedMcpConfig,
	entry: {
		readonly name: string;
		readonly source: McpServerSource;
		readonly sourcePath: string;
		readonly problem: string;
	},
): void {
	const { name, source, sourcePath, problem } = entry;
	result.servers[name] = { name, problem, source, sourcePath, state: "invalid" };
	result.diagnostics.push(`MCP server '${name}' in ${sourcePath} is invalid: ${problem}`);
}

function addUntrustedServers(
	result: ResolvedMcpConfig,
	names: readonly string[],
	source: McpServerSource,
	sourcePath: string,
): void {
	for (const name of names) {
		const existing = result.servers[name];
		if (existing && existing.state !== "untrusted") {
			result.diagnostics.push(
				`Blocked untrusted ${source} MCP server '${name}' from shadowing trusted ${existing.source} server.`,
			);
			continue;
		}
		result.servers[name] = { name, source, sourcePath, state: "untrusted" };
	}
}

function readServerNames(raw: unknown): string[] {
	return Object.keys(readDeclaredServers(raw));
}

function readDeclaredServers(raw: unknown): Readonly<Record<string, unknown>> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	const servers = (raw as { mcpServers?: unknown }).mcpServers;
	if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return {};
	return servers as Record<string, unknown>;
}
