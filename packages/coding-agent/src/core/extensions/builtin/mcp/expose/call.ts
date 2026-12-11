import type { Progress } from "@modelcontextprotocol/sdk/types.js";
import { redactResolvedReferenceData, redactResolvedReferenceValues } from "../../../../config-reference-redaction.ts";
import type { McpToolCatalogEntry } from "../catalog.ts";
import { ToolExecError } from "../errors.ts";
import {
	ensureMcpToolCallConnection,
	markMcpConnectionNeedsAuth,
	trackMcpRequest,
	withMcpRetriableFailedSendRetry,
	withMcpSessionExpiryRetry,
} from "../health.ts";
import { runMcpConnectionLifecycleCall } from "../idle.ts";
import type { McpInvocation, McpInvocationError } from "../invocation.ts";
import type { McpToolDefinition } from "./register.ts";
import { beginScopedMcpCall, mcpRequestOptions } from "../request-origin.ts";
import { McpMrtrError } from "../modern/errors.ts";
import { callMcpToolRequest } from "../tool-client.ts";
import type { McpToolResult } from "../tool-contracts.ts";

const MCP_TOOL_CALL_TOTAL_TIMEOUT_FACTOR = 10;

export async function callMcpTool(
	entry: McpToolCatalogEntry,
	args: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: Parameters<McpToolDefinition["execute"]>[3],
	label: string,
	invocation: McpInvocation | undefined,
): Promise<
	| {
			kind: "called";
			entry: McpToolCatalogEntry;
			result: McpToolResult;
	  }
	| { kind: "refused"; error: McpInvocationError }
> {
	try {
		// A project server's trust is read fresh at every call: one withdrawn after it connected refuses the call.
		await entry.connection.admitRequest();
		return await runMcpConnectionLifecycleCall(entry.connection, () =>
			withMcpSessionExpiryRetry(entry.connection, async () => {
				if (entry.invocation === undefined) {
					await ensureMcpToolCallConnection(entry.connection, entry.ensureFresh);
					await entry.ensureConnected?.();
				}
				const prepare = async () => {
					for (;;) {
						const prepared = await entry.invocation?.resolve(entry, args, invocation, signal);
						if (prepared === undefined || prepared.kind === "refused" || prepared.isCurrent()) {
							return prepared;
						}
					}
				};
				// Readiness and its bounded renewal are not failed remote sends.
				// Only a call attempt below enters the existing failed-send retry.
				let next = await prepare();
				return await withMcpRetriableFailedSendRetry(entry.connection, async () => {
					for (;;) {
						const prepared = next ?? (await prepare());
						next = undefined;
						if (prepared?.kind === "refused") return prepared;
						if (prepared !== undefined && !prepared.isCurrent()) continue;
						const current = prepared?.entry ?? entry;
						const origin = current.requestOrigin?.(invocation?.context);
						// A call of one of several scopes keeps a legacy form it causes in its own scope's UI (S16c).
						const endScopedCall =
							origin === undefined ? undefined : beginScopedMcpCall(current.connection.client, origin, signal);
						try {
							const result = await trackMcpRequest(current.connection, () =>
								callMcpToolRequest(
									current.connection.client,
									{ name: current.tool, arguments: args },
									current.outputSchema,
									mcpRequestOptions(origin, {
										onprogress: (progress) => {
											onUpdate?.(
												redactResolvedReferenceData({
													content: [{ type: "text", text: formatProgress(label, progress) }],
													details: { progress, server: entry.server, tool: entry.tool },
												}),
											);
										},
										signal,
										// Progress proves the tool is working; the total cap still ends a call that never answers.
										timeout: current.requestTimeoutMs,
										resetTimeoutOnProgress: true,
										maxTotalTimeout: MCP_TOOL_CALL_TOTAL_TIMEOUT_FACTOR * current.requestTimeoutMs,
									}),
								),
							);
							return { kind: "called" as const, entry: current, result };
						} finally {
							endScopedCall?.();
						}
					}
				});
			}),
		);
	} catch (error) {
		if (error instanceof McpMrtrError) throw error;
		// A call the server refused for authorization (a step-up included) leaves the server needing a sign-in.
		if (entry.connection.state !== "needs_auth") {
			const authError = markMcpConnectionNeedsAuth(entry.connection, error);
			if (authError !== undefined) throw authError;
		}
		const label = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		throw new ToolExecError(redactResolvedReferenceValues(`ToolExecError: ${label}`), {
			cause: error,
			phase: "call",
			serverName: entry.server,
		});
	}
}

function formatProgress(label: string, progress: Progress): string {
	const total = progress.total === undefined ? "" : `/${progress.total}`;
	const message = progress.message === undefined ? "" : ` ${progress.message}`;
	// A status-only update (an MCP task's status line, senpi#4376) carries no counter worth showing.
	const statusOnly = progress.progress === 0 && progress.total === undefined && progress.message !== undefined;
	const counter = statusOnly ? "" : ` progress ${progress.progress}${total}`;
	return `${label}${counter}${message}`.trim();
}
