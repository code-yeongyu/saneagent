import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { redactResolvedReferenceValues } from "../../../../config-reference-redaction.ts";
import { McpMrtrError } from "./errors.ts";

/**
 * Whether an operation has sent a private answer (`inputResponses`). Server text in a `private` operation could echo
 * that answer, so it is never surfaced; an `open` operation never carried one and gets the server's own words.
 */
export type ModernPrivacy = "open" | "private";

export const SERVER_ERROR_TEXT_LIMIT = 500;
const PROGRESS_TEXT_LIMIT = 200;
const SERVER_LOG_TEXT_LIMIT = 2000;
const LOG_LEVELS: ReadonlySet<string> = new Set([
	"debug",
	"info",
	"notice",
	"warning",
	"error",
	"critical",
	"alert",
	"emergency",
]);

/** A log notification's data as text; structured data is serialized, never forwarded as an object. */
function logText(data: unknown): string {
	if (typeof data === "string") return data;
	return JSON.stringify(data) ?? "";
}

/** Local `data` of a server JSON-RPC error (the server's own `data` is never kept), mapped to its bounded text. */
const serverErrors = new WeakMap<object, { readonly text?: string }>();

/** The server's code and bounded text when `error` is a server JSON-RPC error (not a local SDK timeout or close). */
export function readModernServerError(error: unknown): { readonly code: number; readonly text?: string } | undefined {
	if (typeof error !== "object" || error === null || !("code" in error) || !("data" in error)) return undefined;
	const { code, data } = error;
	if (typeof code !== "number" || typeof data !== "object" || data === null) return undefined;
	const entry = serverErrors.get(data);
	return entry === undefined ? undefined : { code, text: entry.text };
}

export function boundServerText(text: string, limit: number): string | undefined {
	const printable = text.replace(/\p{Cc}+/gu, " ").trim();
	if (printable === "") return undefined;
	return redactResolvedReferenceValues(printable.slice(0, limit));
}

/** Control/diagnostic payloads are private from admission, not merely after consent starts. */
export function sanitizeModernMessage(message: JSONRPCMessage, privacy: ModernPrivacy): JSONRPCMessage | undefined {
	if ("error" in message) {
		const text = privacy === "open" ? boundServerText(message.error.message, SERVER_ERROR_TEXT_LIMIT) : undefined;
		// The server's error.data is never surfaced, in either kind of operation.
		const data = {};
		serverErrors.set(data, { text });
		return {
			jsonrpc: "2.0",
			id: message.id,
			error: { code: message.error.code, message: text ?? "MCP server request failed.", data },
		};
	}
	if (!("method" in message)) return message;
	if ("id" in message) throw new McpMrtrError("MCP_MRTR_INVALID_RESULT");
	if (message.method === "notifications/progress") {
		const params = message.params;
		if (
			!params ||
			typeof params.progress !== "number" ||
			!Number.isFinite(params.progress) ||
			(params.total !== undefined && (typeof params.total !== "number" || !Number.isFinite(params.total)))
		)
			return undefined;
		const text =
			privacy === "open" && typeof params.message === "string"
				? boundServerText(params.message, PROGRESS_TEXT_LIMIT)
				: undefined;
		return {
			jsonrpc: "2.0",
			method: message.method,
			params: {
				progressToken: params.progressToken,
				progress: params.progress,
				...(params.total === undefined ? {} : { total: params.total }),
				...(text === undefined ? {} : { message: text }),
			},
		};
	}
	if (message.method === "notifications/message") {
		const params = message.params ?? {};
		const text = privacy === "open" ? boundServerText(logText(params.data), SERVER_LOG_TEXT_LIMIT) : undefined;
		if (text === undefined)
			return {
				jsonrpc: "2.0",
				method: message.method,
				params: { level: "info", data: "MCP server diagnostic suppressed." },
			};
		const logger = typeof params.logger === "string" ? boundServerText(params.logger, 100) : undefined;
		return {
			jsonrpc: "2.0",
			method: message.method,
			params: {
				level: typeof params.level === "string" && LOG_LEVELS.has(params.level) ? params.level : "info",
				...(logger === undefined ? {} : { logger }),
				data: text,
			},
		};
	}
	return message;
}
