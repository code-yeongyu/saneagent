import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { Progress } from "@modelcontextprotocol/sdk/types.js";
import type { TSchema } from "typebox";
import { redactResolvedReferenceData, redactResolvedReferenceValues } from "../../../../config-reference-redaction.ts";
import type { ToolDefinition } from "../../../types.ts";
import { forgetDispatchApproval } from "../../permission-system/dispatch.ts";
import { registerDispatchIdentity } from "../../permission-system/dispatch-metadata.ts";
import { registerToolNameAliases } from "../../permission-system/tool-name-aliases.ts";
import { deriveMcpRegistrationId } from "../../tool-search/engine/marker.ts";
import type { McpToolCatalogEntry } from "../catalog.ts";
import type { McpToolResult } from "../tool-contracts.ts";
import { ToolExecError } from "../errors.ts";
import { applyMcpOutputGuard } from "../guard/output-guard.ts";
import type { McpInvocation, McpInvocationError } from "../invocation.ts";
import { McpToolSchemaError } from "../modern/tool-schema.ts";
import { callMcpTool } from "./call.ts";
import { assertMcpToolNames, buildMcpToolNameAliases } from "./naming.ts";
import {
	buildMcpToolNames,
	convertJsonSchemaToTypeBox,
	type McpContentBlock,
	type McpMappedContentBlock,
	type McpToolResultLike,
	mapMcpToolResult,
} from "./schema-compat.ts";

export interface McpToolDetails {
	server: string;
	tool: string;
	preview?: string;
	progress?: Progress;
	error?: McpInvocationError;
}

type McpAgentContent = TextContent | ImageContent;
export type McpToolDefinition = ToolDefinition<TSchema, McpToolDetails | undefined, unknown>;
type WarnFn = (message: string) => void;

export interface McpCatalogRegistrationOptions {
	readonly refreshActiveSetWhenEmpty?: boolean;
}

export interface McpNamedCatalogEntry {
	readonly entry: McpToolCatalogEntry;
	readonly name: string;
}

/** Pair each catalog entry with its stable, collision-resolved mcp tool name.
 * Shared by the full-tool builder and the Tier-B search catalog so names never
 * drift between the two. A stored permission for a tool's pre-D-42 name follows it to the current one. */
export function mapMcpCatalogNames(entries: readonly McpToolCatalogEntry[], warn?: WarnFn): McpNamedCatalogEntry[] {
	const sorted = [...entries].sort(compareCatalogEntries);
	const nameEntries = sorted.map((entry) => ({ serverName: entry.server, toolName: entry.tool }));
	const names = buildMcpToolNames(nameEntries, warn);
	assertMcpToolNames(names);
	registerToolNameAliases(buildMcpToolNameAliases(nameEntries, names));
	return sorted.map((entry, index) => ({ entry, name: names[index] ?? "" }));
}

export interface McpLegacyToolName {
	readonly current: string;
	readonly registrationId: string;
}

/** Pre-D-42 name -> the registered tool it now names, for every tool whose name changed. */
export function mapMcpLegacyToolNames(
	tools: readonly { readonly name: string; readonly server: string; readonly toolName: string }[],
): Map<string, McpLegacyToolName> {
	const aliases = buildMcpToolNameAliases(
		tools.map((tool) => ({ serverName: tool.server, toolName: tool.toolName })),
		tools.map((tool) => tool.name),
	);
	const byName = new Map(tools.map((tool) => [tool.name, tool] as const));
	const resolved = new Map<string, McpLegacyToolName>();
	for (const [legacy, current] of aliases) {
		const tool = byName.get(current);
		if (tool !== undefined)
			resolved.set(legacy, { current, registrationId: deriveMcpRegistrationId(tool.server, tool.toolName) });
	}
	return resolved;
}

export function buildMcpToolDefinitions(entries: readonly McpToolCatalogEntry[], warn?: WarnFn): McpToolDefinition[] {
	return mapMcpCatalogNames(entries, warn).map(({ entry, name }) => createMcpToolDefinition(entry, name));
}

function createMcpToolDefinition(entry: McpToolCatalogEntry, name: string): McpToolDefinition {
	const converted = convertJsonSchemaToTypeBox(entry.schema, entry.modern, (error) =>
		entry.connection.reportSkippedTool(entry.tool, error),
	);
	const label = `${entry.server}/${entry.tool}`;
	registerDispatchIdentity(converted.schema, () => entry.invocation?.identity(entry));
	return {
		name,
		label,
		description: entry.description ?? `MCP tool ${label}`,
		parameters: converted.schema,
		executionMode: "parallel",
		async execute(
			toolCallId,
			params,
			signal,
			onUpdate,
			context,
		): Promise<AgentToolResult<McpToolDetails | undefined>> {
			const args: Record<string, unknown> = isRecord(params) ? params : {};
			return await executeMcpCatalogEntry(entry, args, signal, onUpdate, {
				toolCallId,
				toolName: name,
				input: args,
				context,
			});
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold(`${name} ${previewArgs(args)}`.trim())), 0, 0);
		},
		renderResult(result, options, theme) {
			const title = options.isPartial
				? `${name}: running`
				: `${name}: ${result.details?.preview ?? "(empty result)"}`;
			return new Text(theme.fg("toolOutput", title), 0, 0);
		},
	};
}

/** Full guarded call path for one catalog entry (lifecycle + retry + output
 * guard). Shared by direct/search tool definitions and the Tier-C proxy. */
export async function executeMcpCatalogEntry(
	entry: McpToolCatalogEntry,
	args: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: Parameters<McpToolDefinition["execute"]>[3],
	invocation?: McpInvocation,
): Promise<AgentToolResult<McpToolDetails | undefined>> {
	try {
		const label = `${entry.server}/${entry.tool}`;
		const outcome = await callMcpTool(entry, args, signal, onUpdate, label, invocation);
		if (outcome.kind === "refused") {
			const guarded = await applyMcpOutputGuard([{ type: "text", text: JSON.stringify({ error: outcome.error }) }], {
				agentDir: entry.agentDir,
				artifacts: entry.artifacts,
				outputGuard: entry.outputGuard,
				server: entry.server,
			});
			return {
				content: toAgentContent(guarded),
				details: redactResolvedReferenceData({
					error: outcome.error,
					preview: outcome.error.kind,
					server: entry.server,
					tool: entry.tool,
				}),
			};
		}
		const current = outcome.entry;
		const mapped = mapMcpToolResult(normalizeCallToolResult(outcome.result));
		if (!mapped.ok) {
			throw new ToolExecError(redactResolvedReferenceValues(mapped.error.message), {
				phase: "call",
				serverName: entry.server,
			});
		}
		const guarded = await applyMcpOutputGuard(mapped.content, {
			agentDir: current.agentDir,
			artifacts: current.artifacts,
			outputGuard: current.outputGuard,
			server: current.server,
		});
		const content = toAgentContent(guarded);
		return {
			content,
			details: redactResolvedReferenceData({
				preview: previewContent(content),
				server: entry.server,
				tool: entry.tool,
			}),
		};
	} catch (error) {
		// A cached tool's schema is compiled on first use; one that cannot compile is reported like a skipped tool.
		const cause = error instanceof Error ? error.cause : undefined;
		const schemaError =
			error instanceof McpToolSchemaError ? error : cause instanceof McpToolSchemaError ? cause : undefined;
		if (schemaError !== undefined && schemaError.code !== "MCP_OUTPUT_SCHEMA_MISMATCH")
			entry.connection.reportSkippedTool(entry.tool, schemaError);
		throw error;
	} finally {
		if (invocation !== undefined) forgetDispatchApproval(invocation.input);
	}
}

function normalizeCallToolResult(result: McpToolResult): McpToolResultLike {
	if ("content" in result || "structuredContent" in result || "isError" in result) {
		const candidate = result as Record<string, unknown>;
		const normalized: McpToolResultLike = {};
		if (isMcpContentBlockArray(candidate.content)) normalized.content = candidate.content;
		if (typeof candidate.isError === "boolean") normalized.isError = candidate.isError;
		if ("structuredContent" in candidate) normalized.structuredContent = candidate.structuredContent;
		return normalized;
	}
	return { structuredContent: result.toolResult };
}

function isMcpContentBlockArray(value: unknown): value is McpContentBlock[] {
	return Array.isArray(value);
}

function toAgentContent(blocks: readonly McpMappedContentBlock[]): McpAgentContent[] {
	return blocks.map((block) => {
		if (block.type === "text" || block.type === "image") return block;
		return { type: "text", text: JSON.stringify(block) };
	});
}

function previewContent(content: readonly McpAgentContent[]): string {
	return truncatePreview(
		content
			.map((block) => (block.type === "text" ? block.text : `[${block.mimeType} image]`))
			.join(" ")
			.trim() || "(empty result)",
	);
}

function previewArgs(args: unknown): string {
	const text = JSON.stringify(args);
	return text === undefined ? "" : truncatePreview(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncatePreview(value: string): string {
	return value.length <= 120 ? value : `${value.slice(0, 117)}...`;
}

function compareCatalogEntries(left: McpToolCatalogEntry, right: McpToolCatalogEntry): number {
	return left.server.localeCompare(right.server) || left.tool.localeCompare(right.tool);
}
