function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function hasMessagesArray(value: unknown): value is { messages: unknown[] } {
	return isObject(value) && Array.isArray(value.messages);
}

const SYNTHETIC_OUTPUT = "Tool output unavailable (interrupted before result)";

type ChatCompletionMessage = Record<string, unknown>;
type ChatCompletionToolCall = Record<string, unknown> & { id: string };

type ToolCallIdKey = "tool_call_id" | "toolCallId";

/**
 * Reads a tool-call field the way it will reach the wire. Chat Completions transports hand
 * `before_provider_request` hooks the wire names (`tool_calls`, `tool_call_id`). The Mistral
 * adapter (`mistral-conversations`) hands them its pre-wire payload and renames `toolCalls` and
 * `toolCallId` afterwards, copying the message with object spread, so an own enumerable camelCase
 * key replaces the snake_case one. Only that payload spells these fields in camelCase, and the
 * session model cannot tell it apart: compaction can send a session's history to another model.
 */
function readToolField(
	message: Record<string, unknown>,
	snake: string,
	camel: string,
): { value: unknown; key: string } {
	if (Object.prototype.propertyIsEnumerable.call(message, camel)) return { value: message[camel], key: camel };
	return { value: message[snake], key: snake };
}

/** One declared call still waiting for its result. Ids can repeat, so each declaration keeps its own slot. */
type PendingToolCall = { id: string; idKey: ToolCallIdKey };

function isToolCall(value: unknown): value is ChatCompletionToolCall {
	return isObject(value) && typeof value.id === "string" && value.id.length > 0;
}

function getToolCalls(value: unknown): { calls: ChatCompletionToolCall[]; idKey: ToolCallIdKey } | undefined {
	if (!isObject(value) || value.role !== "assistant") return undefined;
	const { value: calls, key } = readToolField(value, "tool_calls", "toolCalls");
	if (!Array.isArray(calls)) return undefined;
	for (const call of calls) {
		if (!isToolCall(call)) return undefined;
	}
	return { calls, idKey: key === "toolCalls" ? "toolCallId" : "tool_call_id" };
}

function isToolRoleMessage(value: unknown): value is ChatCompletionMessage {
	return isObject(value) && value.role === "tool";
}

function getToolCallId(message: ChatCompletionMessage): string | undefined {
	const { value } = readToolField(message, "tool_call_id", "toolCallId");
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function createSyntheticToolMessage(toolCallId: string, idKey: ToolCallIdKey): ChatCompletionMessage {
	return {
		role: "tool",
		[idKey]: toolCallId,
		content: SYNTHETIC_OUTPUT,
	};
}

function flushMissingToolResults(pendingToolCalls: PendingToolCall[], sanitizedMessages: unknown[]): boolean {
	if (pendingToolCalls.length === 0) return false;
	for (const { id, idKey } of pendingToolCalls) {
		sanitizedMessages.push(createSyntheticToolMessage(id, idKey));
	}
	pendingToolCalls.length = 0;
	return true;
}

/** Repairs OpenAI Chat Completions request messages by keeping tool call/output pairs balanced. */
export function sanitizeOpenAIChatCompletionsPayload(payload: unknown): unknown {
	if (!hasMessagesArray(payload)) return payload;

	let changed = false;
	const sanitizedMessages: unknown[] = [];
	// Declaration order, which is the order synthetic results are emitted in.
	const pendingToolCalls: PendingToolCall[] = [];

	for (const message of payload.messages) {
		const toolCalls = getToolCalls(message);
		if (toolCalls) {
			if (flushMissingToolResults(pendingToolCalls, sanitizedMessages)) changed = true;

			sanitizedMessages.push(message);
			for (const call of toolCalls.calls) pendingToolCalls.push({ id: call.id, idKey: toolCalls.idKey });
			continue;
		}

		if (isToolRoleMessage(message)) {
			const toolCallId = getToolCallId(message);
			const pendingIndex = toolCallId ? pendingToolCalls.findIndex((call) => call.id === toolCallId) : -1;
			if (pendingIndex < 0) {
				changed = true;
				continue;
			}

			sanitizedMessages.push(message);
			pendingToolCalls.splice(pendingIndex, 1);
			continue;
		}

		if (flushMissingToolResults(pendingToolCalls, sanitizedMessages)) changed = true;
		sanitizedMessages.push(message);
	}

	if (flushMissingToolResults(pendingToolCalls, sanitizedMessages)) changed = true;

	if (!changed) return payload;
	return { ...payload, messages: sanitizedMessages };
}
