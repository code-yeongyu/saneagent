import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { installModernRequestAdapter } from "../../src/core/extensions/builtin/mcp/modern/request.ts";
import { ModernSdkBridge } from "../../src/core/extensions/builtin/mcp/modern/sdk-bridge.ts";
import { ModernHttpTransport } from "../../src/core/extensions/builtin/mcp/modern/transport.ts";
import { callMcpTool } from "../../src/core/extensions/builtin/mcp/expose/call.ts";
import type { McpToolCatalogEntry } from "../../src/core/extensions/builtin/mcp/catalog.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";

describe("an MCP task result is checked against the tool's outputSchema on the real call path (senpi#4376)", () => {
	it.each([
		{ structured: { n: 1 }, outcome: "called" },
		{ structured: { n: "one" }, outcome: "mismatch" },
	] as const)(
		"a final task result with structuredContent $structured is $outcome",
		async ({ structured, outcome }) => {
			const id = "synthetic-task";
			const seen: Array<{ method: string; params: Record<string, unknown>; headers: Headers }> = [];
			const updates: string[] = [];
			const caller = new AbortController();
			const mode = "complete" as const;
			const task = {
				taskId: id,
				status: "working",
				statusMessage: "processing batch",
				createdAt: "2026-07-28T00:00:00Z",
				lastUpdatedAt: "2026-07-28T00:00:00Z",
				ttlMs: null,
				pollIntervalMs: 0,
			};
			const client = new Client({ name: "fixture", version: "1" });
			installModernRequestAdapter(client, { version: "2026-07-28" });
			const transport = new ModernSdkBridge(
				new ModernHttpTransport({
					url: "https://synthetic.invalid/mcp",
					clientInfo: { name: "fixture", version: "1" },
					clientCapabilities: {},
					fetch: async (_url, init) => {
						const request = JSON.parse(String(init?.body)) as {
							id: number;
							method: string;
							params: Record<string, unknown>;
						};
						seen.push({ ...request, headers: new Headers(init?.headers) });
						const result =
							request.method === "tools/call"
								? { ...task, resultType: "task" }
								: request.method === "tasks/get"
									? {
											...task,
											status: "completed",
											result: { content: [{ type: "text", text: "done" }], structuredContent: structured },
										}
									: {};
						return Response.json({ jsonrpc: "2.0", id: request.id, result });
					},
				}),
				{
					resultType: "complete",
					supportedVersions: ["2026-07-28"],
					capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } },
					_meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } },
				},
				"2026-07-28",
			);
			await client.connect(transport);
			const connection = Object.create(ServerConnection.prototype) as ServerConnection;
			Object.defineProperties(connection, {
				client: { value: client },
				state: { value: "connected" },
			});
			const entry: McpToolCatalogEntry = {
				server: "fixture",
				tool: "test",
				schema: { type: "object" },
				outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
				connection,
				requestTimeoutMs: 1000,
				// The preflight is outside this test's request contract.
				invocation: {
					identity: () => ({ owner: entry, operation: "fixture", metadata: "fixture" }),
					resolve: async () => ({ kind: "ready", entry, isCurrent: () => true }),
				},
			};
			try {
				const pending = callMcpTool(
					entry,
					{},
					caller.signal,
					(update: AgentToolResult<unknown>) => {
						for (const content of update.content) if (content.type === "text") updates.push(content.text);
					},
					"fixture",
					undefined,
				);
				if (outcome === "called") {
					expect(await pending).toMatchObject({ kind: "called", result: { structuredContent: { n: 1 } } });
				} else {
					await expect(pending).rejects.toMatchObject({ cause: { code: "MCP_OUTPUT_SCHEMA_MISMATCH" } });
				}
				expect(seen.map((request) => request.method)).toContain("tasks/get");
			} finally {
				await client.close();
			}
		},
	);
});
