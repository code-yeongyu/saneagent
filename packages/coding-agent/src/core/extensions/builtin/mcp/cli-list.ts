import { redactResolvedReferenceValues } from "../../../config-reference-redaction.ts";
import { loadMcpConfig } from "./config.ts";
import type { ResolvedMcpConfig, ResolvedMcpServer } from "./config-schema.ts";
import { getMcpService } from "./service.ts";

export interface McpCliListDeps {
	readonly cwd: string;
	readonly agentDir: string;
	readonly env: Record<string, string | undefined>;
	readonly projectTrusted: boolean;
	readonly log: (line: string) => void;
	readonly error: (line: string) => void;
}

export interface McpCliListRow {
	readonly name: string;
	readonly source: ResolvedMcpServer["source"];
	readonly enabled: boolean;
	readonly state: string;
	readonly transport?: "stdio" | "http";
	readonly tools?: number;
	readonly error?: string;
}

/** `senpi mcp list [--json]`: connects every enabled server; 1 when an entry is invalid or a server did not connect. */
export async function runMcpCliList(json: boolean, deps: McpCliListDeps): Promise<number> {
	let config: ResolvedMcpConfig;
	try {
		config = loadMcpConfig({
			agentDir: deps.agentDir,
			cwd: deps.cwd,
			env: deps.env,
			projectTrusted: deps.projectTrusted,
		});
	} catch (error) {
		deps.error(redactResolvedReferenceValues(error instanceof Error ? error.message : String(error)));
		return 1;
	}
	const rows = await connectAll(config, deps);
	if (json) deps.log(JSON.stringify({ servers: rows, errors: config.diagnostics }, null, 2));
	else printRows(rows, config.diagnostics, deps);
	const failed = rows.some((row) => row.state === "invalid" || (row.enabled && row.state !== "connected"));
	return failed ? 1 : 0;
}

async function connectAll(config: ResolvedMcpConfig, deps: McpCliListDeps): Promise<McpCliListRow[]> {
	const service = getMcpService();
	await service.attachSession(
		{ type: "session_start", reason: "startup" },
		{ cwd: deps.cwd, hasUI: false, isProjectTrusted: () => deps.projectTrusted, mode: "print" },
		{ getActiveTools: () => [], registerTool: () => undefined, setActiveTools: () => undefined },
		{ agentDir: deps.agentDir, env: deps.env, projectTrusted: deps.projectTrusted },
	);
	try {
		return await Promise.all(Object.values(config.servers).map((server) => listRow(server)));
	} finally {
		await service.dispose("quit");
	}
}

async function listRow(server: ResolvedMcpServer): Promise<McpCliListRow> {
	const base = {
		name: server.name,
		source: server.source,
		enabled: server.state === "enabled",
		...(server.transport === undefined ? {} : { transport: server.transport }),
	};
	if (server.state !== "enabled") {
		return { ...base, state: server.state, ...(server.problem === undefined ? {} : { error: server.problem }) };
	}
	const connection = getMcpService().getConnection(server.name);
	if (connection === undefined) return { ...base, state: "not_spawned" };
	try {
		const client = await connection.connect();
		const listed = await client.listTools({}, { timeout: server.config?.requestTimeoutMs });
		return { ...base, state: connection.state, tools: listed.tools.length };
	} catch (error) {
		const message = redactResolvedReferenceValues(error instanceof Error ? error.message : String(error));
		return { ...base, state: connection.state === "connected" ? "degraded" : connection.state, error: message };
	}
}

function printRows(rows: readonly McpCliListRow[], diagnostics: readonly string[], deps: McpCliListDeps): void {
	if (rows.length === 0) deps.log("No MCP servers configured.");
	for (const row of rows) {
		const tools = row.tools === undefined ? "" : ` tools=${row.tools}`;
		const note = row.state === "untrusted" ? " (project not trusted; ignored)" : "";
		deps.log(`${row.name} ${row.state} source=${row.source}${tools}${note}`);
		if (row.error !== undefined) deps.log(`  error: ${row.error}`);
	}
	for (const diagnostic of diagnostics) deps.error(diagnostic);
}
