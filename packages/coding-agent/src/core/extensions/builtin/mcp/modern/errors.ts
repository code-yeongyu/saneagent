const messages = {
	MCP_MRTR_ROUND_LIMIT: "Request stopped after 8 input rounds; start a new request to continue.",
	MCP_MRTR_INPUT_LIMIT: "Server input exceeds the client's supported limits.",
	MCP_MRTR_INVALID_INPUT: "Server returned an invalid input request or form schema.",
	MCP_MRTR_UNSUPPORTED_INPUT: "Server requested an undeclared client feature.",
	MCP_MRTR_PROCESSING_UNAVAILABLE: "Elicitation processing unavailable.",
	MCP_MRTR_INVALID_RESULT: "Server returned an unsupported or invalid result type/shape.",
	MCP_MRTR_CONTEXT_CHANGED: "Request stopped because its session or server authorization changed.",
	MCP_MRTR_CANCELLED: "Request was canceled before completion.",
	MCP_MRTR_TIMEOUT: "Request exceeded its operation deadline.",
	MCP_MRTR_TRANSPORT_FAILED: "Request could not complete; it was not automatically replayed.",
	MCP_MRTR_SERVER_ERROR: "MCP server returned an error.",
	MCP_MRTR_TOOL_UNAVAILABLE: "The server no longer offers this tool; its catalog is being refreshed.",
	MCP_TASK_TIMEOUT: "Task exceeded SENPI_MCP_TASK_TIMEOUT_MS; cancellation was requested.",
	MCP_TASK_FAILED: "Task failed with a JSON-RPC error.",
	MCP_TASK_CANCELLED: "Task was cancelled by the server.",
} as const;

export type McpMrtrErrorCode = keyof typeof messages;

/** Server-facing details. `remoteMessage` is already bounded and redacted, and is set only for operations that never sent a private answer. */
export interface McpMrtrErrorDetails {
	readonly remoteMessage?: string;
	readonly httpStatus?: number;
}

export class McpMrtrError extends Error {
	readonly source = "local";
	readonly retriable = false;
	readonly code: McpMrtrErrorCode;
	readonly remoteCode?: number;
	readonly remoteMessage?: string;
	readonly httpStatus?: number;
	constructor(code: McpMrtrErrorCode, remoteCode?: number, taskId?: string, details: McpMrtrErrorDetails = {}) {
		const remote = remoteCode === undefined ? "" : ` (remote code ${remoteCode})`;
		const status = details.httpStatus === undefined ? "" : ` (HTTP ${details.httpStatus})`;
		const text = details.remoteMessage === undefined ? "" : `: ${details.remoteMessage}`;
		super(`${taskId === undefined ? "" : `Task ${taskId}: `}${messages[code]}${remote}${status}${text}`);
		this.code = code;
		this.remoteCode = remoteCode;
		this.remoteMessage = details.remoteMessage;
		this.httpStatus = details.httpStatus;
		this.name = "McpMrtrError";
	}
}
