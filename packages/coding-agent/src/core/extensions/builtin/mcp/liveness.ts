import type { ServerConnection } from "./connection.ts";
import { McpMrtrError } from "./modern/errors.ts";
import { isModernMcpClient } from "./modern/request.ts";
import { loadMcpSdkTypes } from "./sdk.lazy.ts";

export interface McpLivenessOptions {
	readonly timeoutMs: number;
}

/**
 * The one liveness probe for both eras. Legacy sends `ping`; 2026-07-28 removed `ping`, so a modern connection asks
 * `server/discover`, and any JSON-RPC answer (even an error) proves the server is alive. Only a transport failure or a
 * timeout rejects.
 */
export async function probeMcpLiveness(connection: ServerConnection, options: McpLivenessOptions): Promise<void> {
	const client = connection.client;
	if (!isModernMcpClient(client)) {
		await client.ping({ timeout: options.timeoutMs });
		return;
	}
	const { ResultSchema } = await loadMcpSdkTypes();
	try {
		await client.request({ method: "server/discover", params: {} }, ResultSchema, { timeout: options.timeoutMs });
	} catch (error) {
		if (error instanceof McpMrtrError && error.code === "MCP_MRTR_SERVER_ERROR") return;
		throw error;
	}
}
