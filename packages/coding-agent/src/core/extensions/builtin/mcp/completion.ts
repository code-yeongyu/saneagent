// MCP argument completion (D-48): `completion/complete` for prompt arguments
// and resource-template variables.
//
// Only servers that declare the `completions` capability are asked. Every
// request is bounded (2,000 ms) and capped at 100 values; any failure yields an
// empty list plus a debug log, because a completion popup must never surface
// an error. Per connection and ref there is at most one live request: an
// identical request joins it, a newer keystroke aborts it.

import type { ServerConnection } from "./connection.ts";
import { createMcpLogger } from "./log.ts";
import { type McpRequestOrigin, mcpRequestOptions } from "./request-origin.ts";

export const MCP_COMPLETION_TIMEOUT_MS = 2_000;
export const MCP_COMPLETION_MAX_VALUES = 100;

export type McpCompletionRef =
	| { readonly type: "ref/prompt"; readonly name: string }
	| { readonly type: "ref/resource"; readonly uri: string };

export interface McpCompletionRequest {
	readonly ref: McpCompletionRef;
	readonly argument: { readonly name: string; readonly value: string };
	/** Arguments (or earlier template variables) the user already supplied. */
	readonly context?: { readonly arguments: Readonly<Record<string, string>> };
}

interface InFlightCompletion {
	readonly key: string;
	readonly controller: AbortController;
	readonly values: Promise<string[]>;
}

const inFlight = new WeakMap<ServerConnection, Map<string, InFlightCompletion>>();

export function completeMcpArgument(
	connection: ServerConnection,
	request: McpCompletionRequest,
	options: { readonly requestOrigin?: McpRequestOrigin } = {},
): Promise<string[]> {
	const logger = createMcpLogger(connection.serverName);
	const refKey = request.ref.type === "ref/prompt" ? `prompt:${request.ref.name}` : `resource:${request.ref.uri}`;
	try {
		if (connection.client.getServerCapabilities()?.completions === undefined) return Promise.resolve([]);
	} catch (error) {
		logger.debug(`completion for ${refKey} skipped: ${errorMessage(error)}`);
		return Promise.resolve([]);
	}
	let byRef = inFlight.get(connection);
	if (byRef === undefined) {
		byRef = new Map();
		inFlight.set(connection, byRef);
	}
	const key = JSON.stringify([request.argument.name, request.argument.value, request.context?.arguments ?? {}]);
	const previous = byRef.get(refKey);
	if (previous?.key === key) return previous.values;
	previous?.controller.abort();
	const controller = new AbortController();
	const owner = byRef;
	const values = requestCompletion(connection, request, controller.signal, options.requestOrigin).catch(
		(error: unknown) => {
			logger.debug(
				`completion/complete for ${refKey} argument ${request.argument.name} failed: ${errorMessage(error)}`,
			);
			return [];
		},
	);
	owner.set(refKey, { key, controller, values });
	void values.finally(() => {
		if (owner.get(refKey)?.controller === controller) owner.delete(refKey);
	});
	return values;
}

async function requestCompletion(
	connection: ServerConnection,
	request: McpCompletionRequest,
	signal: AbortSignal,
	requestOrigin: McpRequestOrigin | undefined,
): Promise<string[]> {
	const result = await connection.client.complete(
		{
			ref: request.ref,
			argument: request.argument,
			...(request.context === undefined ? {} : { context: { arguments: request.context.arguments } }),
		},
		mcpRequestOptions(requestOrigin, { signal, timeout: MCP_COMPLETION_TIMEOUT_MS }),
	);
	return result.completion.values.slice(0, MCP_COMPLETION_MAX_VALUES);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
