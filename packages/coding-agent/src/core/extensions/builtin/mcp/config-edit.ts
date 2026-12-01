import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../../../config.ts";
import { McpConfigValidationError } from "./config.ts";
import { parseMcpConfigFile } from "./config-entries.ts";
import { type McpServerConfig, type McpServerDeclaration, validateMcpServerDeclaration } from "./config-schema.ts";

type EditableMcpConfig = Record<string, unknown> & { mcpServers?: Record<string, Record<string, unknown>> };

export function getGlobalMcpConfigPath(agentDir = getAgentDir()): string {
	return join(agentDir, "mcp.json");
}

export function addGlobalMcpServer(name: string, server: McpServerConfig): string {
	const path = getGlobalMcpConfigPath();
	addMcpServerEntry(path, name, stripDefaults(server));
	return path;
}

/**
 * Adds one entry to the config file at `path`. The entry is checked with the single-server validator before anything
 * is written; an existing name is refused; other entries and unknown keys are kept.
 */
export function addMcpServerEntry(path: string, name: string, entry: McpServerDeclaration): void {
	const problem = validateMcpServerDeclaration(name, entry);
	if (problem !== null) throw new McpConfigValidationError(problem);
	const config = readEditableConfig(path);
	if (config.mcpServers?.[name] !== undefined) {
		throw new McpConfigValidationError(`MCP server "${name}" already exists in ${path}.`);
	}
	writeConfig(path, { ...config, mcpServers: { ...(config.mcpServers ?? {}), [name]: { ...entry } } });
}

export function removeMcpServerEntry(path: string, name: string): boolean {
	const config = readEditableConfig(path);
	if (config.mcpServers?.[name] === undefined) return false;
	const { [name]: _removed, ...rest } = config.mcpServers;
	writeConfig(path, { ...config, mcpServers: rest });
	return true;
}

export function hasMcpServerEntry(path: string, name: string): boolean {
	return readEditableConfig(path).mcpServers?.[name] !== undefined;
}

export function setGlobalMcpServerEnabled(name: string, enabled: boolean): boolean {
	return updateMcpServerConfig(getGlobalMcpConfigPath(), name, { enabled });
}

/** Update only a resolved global/project source, retaining placeholders and unrelated fields. */
export function updateMcpServerConfig(
	path: string,
	name: string,
	patch: Readonly<Pick<Partial<McpServerConfig>, "enabled" | "exposure">>,
): boolean {
	const config = readEditableConfig(path);
	const existing = config.mcpServers?.[name];
	if (existing === undefined) return false;
	writeConfig(path, { ...config, mcpServers: { ...(config.mcpServers ?? {}), [name]: { ...existing, ...patch } } });
	return true;
}

function readEditableConfig(path: string): EditableMcpConfig {
	if (!existsSync(path)) return {};
	const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
	assertEditableEnvelope(raw);
	return raw as EditableMcpConfig;
}

// An edit touches one entry (checked by its caller); another invalid entry in the file must not block it.
function assertEditableEnvelope(raw: unknown): void {
	parseMcpConfigFile(raw, { source: "project" });
}

function writeConfig(path: string, config: EditableMcpConfig): void {
	assertEditableEnvelope(config);
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	renameSync(temporary, path);
}

function stripDefaults(server: McpServerConfig): McpServerDeclaration {
	if (server.type === "http") return { type: "http", url: server.url ?? "" };
	return { type: "stdio", command: server.command ?? "", args: server.args };
}
