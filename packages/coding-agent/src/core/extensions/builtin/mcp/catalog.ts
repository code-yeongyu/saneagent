import type { McpListedTool as ListedTool } from "./tool-contracts.ts";
import { listMcpTools } from "./tool-client.ts";
import { isModernMcpClient } from "./modern/request.ts";
import { legacyToolSchemaProblem } from "./expose/schema-compat.ts";
import { type McpToolSchemaError, modernToolSchemaProblem } from "./modern/tool-schema.ts";
import type { McpCachedServerCatalog } from "./catalog-cache.ts";
import type { McpServerDeclaredConfig, McpSettings } from "./config-schema.ts";
import type { ServerConnection } from "./connection.ts";
import { collectAllPages } from "./expose/pagination.ts";
import type { McpOutputArtifacts } from "./guard/output-guard.ts";
import type { McpEnsureFreshAuth } from "./health.ts";
import type { McpInvocationResolver } from "./invocation.ts";
import type { McpRequestOriginFor } from "./request-origin.ts";

export interface McpToolCatalogEntry {
	requestOrigin?: McpRequestOriginFor;
	server: string;
	tool: string;
	schema: ListedTool["inputSchema"];
	outputSchema?: ListedTool["outputSchema"];
	modern?: boolean;
	description?: string;
	annotations?: ListedTool["annotations"];
	requestTimeoutMs: number;
	connection: ServerConnection;
	ensureConnected?: () => Promise<void>;
	ensureFresh?: McpEnsureFreshAuth;
	agentDir?: string;
	artifacts?: McpOutputArtifacts;
	outputGuard?: McpSettings["outputGuard"];
	invocation?: McpInvocationResolver;
}

type McpToolCatalogOptions = Pick<
	McpToolCatalogEntry,
	"agentDir" | "artifacts" | "ensureFresh" | "outputGuard" | "invocation" | "requestOrigin"
>;

export async function collectToolCatalog(
	server: string,
	connection: ServerConnection,
	config: McpServerDeclaredConfig,
	options: McpToolCatalogOptions = {},
): Promise<McpToolCatalogEntry[]> {
	const client = connection.client;
	const result = await collectAllPages<ListedTool>((cursor) =>
		listMcpTools(client, cursor === undefined ? {} : { cursor }, { timeout: config.requestTimeoutMs }),
	);
	const modern = isModernMcpClient(client);
	return offerableTools(result.items, modern ? modernToolSchemaProblem : legacyProblem, connection).map((tool) => ({
		requestOrigin: options.requestOrigin,
		annotations: tool.annotations,
		agentDir: options.agentDir,
		artifacts: options.artifacts,
		connection,
		description: tool.description,
		ensureFresh: options.ensureFresh,
		invocation: options.invocation,
		outputGuard: options.outputGuard,
		requestTimeoutMs: config.requestTimeoutMs,
		schema: tool.inputSchema,
		outputSchema: tool.outputSchema,
		modern,
		server,
		tool: tool.name,
	}));
}

/** Leave out only the tools whose schema cannot be offered, never their valid siblings; the connection reports
 * each skipped tool through the server log and its status record (diagnostics carry no schema or arguments). */
function offerableTools(
	tools: readonly ListedTool[],
	schemaProblem: (tool: ListedTool) => McpToolSchemaError | undefined,
	connection: ServerConnection,
): ListedTool[] {
	const skipped = new Map<string, { code: string; message: string }>();
	const offerable = tools.filter((tool) => {
		const problem = schemaProblem(tool);
		if (problem !== undefined) skipped.set(tool.name, { code: problem.code, message: problem.message });
		return problem === undefined;
	});
	connection.reportSkippedTools(skipped);
	return offerable;
}

/** What registering these tools with this catalog's resources and prompts exposes;
 * equal identities register identical definitions. */
export function mcpRegistrationIdentity(
	tools: readonly McpToolCatalogEntry[],
	catalog: McpCachedServerCatalog | undefined,
): string {
	return JSON.stringify([
		tools.map((entry) => [
			entry.tool,
			entry.description,
			entry.schema,
			entry.outputSchema,
			entry.modern,
			entry.annotations,
		]),
		catalog?.resources ?? [],
		catalog?.prompts ?? [],
	]);
}

export function cachedToolsToCatalogEntries(
	server: string,
	catalog: McpCachedServerCatalog,
	connection: ServerConnection,
	requestTimeoutMs: number,
	ensureConnected: () => Promise<void>,
	options: McpToolCatalogOptions = {},
): McpToolCatalogEntry[] {
	const modern = connection.state === "connected" ? isModernMcpClient(connection.client) || undefined : catalog.modern;
	// Modern schemas of a cached catalog compile on first use (senpi#5402); legacy refs are a cheap walk.
	return offerableTools(catalog.tools, modern === true ? noProblem : legacyProblem, connection).map((tool) => ({
		requestOrigin: options.requestOrigin,
		annotations: tool.annotations,
		agentDir: options.agentDir,
		artifacts: options.artifacts,
		connection,
		description: tool.description,
		ensureConnected,
		ensureFresh: options.ensureFresh,
		invocation: options.invocation,
		outputGuard: options.outputGuard,
		requestTimeoutMs,
		schema: tool.inputSchema,
		outputSchema: tool.outputSchema,
		modern,
		server,
		tool: tool.name,
	}));
}

function legacyProblem(tool: ListedTool): McpToolSchemaError | undefined {
	return legacyToolSchemaProblem(tool.inputSchema);
}

function noProblem(): undefined {
	return undefined;
}
