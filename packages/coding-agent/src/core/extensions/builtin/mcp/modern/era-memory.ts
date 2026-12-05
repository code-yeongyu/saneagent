import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpProtocolSetting } from "../config-schema.ts";

export type McpEra = { readonly kind: "legacy" } | { readonly kind: "modern"; readonly version: string };

/**
 * The era detected for one connection owner (D-36). It lives as long as the `ServerConnection`, which is scoped to
 * one config and credential identity, and is never persisted. Only `protocol: "auto"` reads or writes it.
 */
export class McpEraMemory {
	#era: McpEra | undefined;
	get era(): McpEra | undefined {
		return this.#era;
	}
	remember(era: McpEra): void {
		this.#era = era;
	}
	forget(): void {
		this.#era = undefined;
	}
}

export interface McpEraSelection {
	readonly protocol: McpProtocolSetting;
	readonly memory: McpEraMemory;
}

export type McpEraMode = "auto" | "legacy" | "modern";

export function selectEraMode(selection: McpEraSelection): McpEraMode {
	if (selection.protocol === "legacy") return "legacy";
	if (selection.protocol === "2026-07-28") return "modern";
	return selection.memory.era?.kind ?? "auto";
}

/**
 * A legacy era is remembered once `initialize` succeeds, and dropped when it is refused the way a modern-only
 * server refuses it: method-not-found, an error naming supported versions, or an HTTP 404/405.
 */
export function trackLegacyInitialize(transport: Transport, memory: McpEraMemory): void {
	let initializeId: string | number | undefined;
	const send = transport.send.bind(transport);
	transport.send = async (message, options) => {
		const initialize = "method" in message && message.method === "initialize" && "id" in message;
		if (initialize) initializeId = message.id;
		try {
			return await send(message, options);
		} catch (error) {
			const status = (error as { code?: unknown } | undefined)?.code;
			if (initialize && (status === 404 || status === 405)) memory.forget();
			throw error;
		}
	};
	const start = transport.start.bind(transport);
	transport.start = async () => {
		const deliver = transport.onmessage;
		transport.onmessage = (message, extra) => {
			if (initializeId !== undefined && "id" in message && message.id === initializeId && "error" in message) {
				const supported = (message.error.data as { supported?: unknown } | undefined)?.supported;
				if (message.error.code === -32601 || Array.isArray(supported)) memory.forget();
			}
			if (initializeId !== undefined && "id" in message && message.id === initializeId && "result" in message) {
				memory.remember({ kind: "legacy" });
			}
			deliver?.(message, extra);
		};
		await start();
	};
}
