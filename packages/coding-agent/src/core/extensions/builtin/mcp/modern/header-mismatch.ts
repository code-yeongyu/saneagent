import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpMrtrError } from "./errors.ts";

/** HeaderMismatch: the server expected different Mcp-Param headers (2026-07-28 Streamable HTTP). */
export const HEADER_MISMATCH = -32020;

/**
 * Lists every page of tools through the same transport, which rebuilds its Mcp-Param header map. A tool that is no
 * longer offered (or whose annotations became invalid and were filtered out) is announced to the catalog as a list
 * change, and the call fails instead of being resent.
 */
export async function relistForHeaderMismatch(client: Client, name: unknown, signal: AbortSignal): Promise<void> {
	let cursor: string | undefined;
	let offered = false;
	do {
		const page = await client.listTools(cursor === undefined ? {} : { cursor }, { signal });
		offered ||= page.tools.some((tool) => tool.name === name);
		cursor = page.nextCursor;
	} while (cursor);
	if (offered) return;
	client.transport?.onmessage?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
	throw new McpMrtrError("MCP_MRTR_TOOL_UNAVAILABLE");
}
