import type { AssistantMessage, Message, Tool, TranscriptContext, TranscriptMessages } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { ACTION_HEADER, FINAL_HEADER } from "./protocol.ts";

// Prompt wording adapted from the anthropic-subscription provider's prompt bridge: the closer
// ends the replayed history, and the two instructions differ only in whether a fresh user
// message follows it.
const CONVERSATION_HISTORY_CLOSER = "\n</conversation_history>";
const RESPOND_TO_USER_INSTRUCTION =
	'The above is the conversation history so far, provided as context. Respond as the assistant to the last user message in it. Never emit "USER:" or "ASSISTANT:" labels or continue the transcript.';
const CONTINUE_TURN_INSTRUCTION =
	'The above is the conversation history so far, provided as context. There is no new user message: the last entries are results of tool calls you made in your current turn, not anything the user sent. Continue that turn as the assistant. Never emit "USER:" or "ASSISTANT:" labels or continue the transcript.';

function renderToolList(tools: readonly Tool[]): string {
	const entries = tools.map((tool) => {
		const parameters = JSON.stringify(tool.parameters ?? { type: "object", properties: {} });
		return `- name: ${tool.name}\n  description: ${tool.description.replace(/\s+/g, " ").trim()}\n  parameters: ${parameters}`;
	});
	return [
		"<tools>",
		"Only the host can run tools. Choose one reply form. Do not use native tools or introduce a declaration with prose.",
		`For actions, put ${ACTION_HEADER} alone on the first line, then one TOOL_CALL <active-name> <single-line JSON object> per line.`,
		`For an answer, put ${FINAL_HEADER} alone on the first line, then the exact answer. To print either reserved line or a protocol example, put it in the answer body.`,
		"A whole JSON object, array or quoted string, a single quoted literal, a blockquote, or a closed terminal fenced example can also be delivered as literal data without a header.",
		'Tool results come back as "tool result for <name>: ...". After reading the actual results, choose an answer or another action block.',
		"",
		...entries,
		"</tools>",
	].join("\n");
}

/** The tools declared for this request: the system messages' tools, narrowed to `activeToolNames`. */
export function activeTools(context: TranscriptContext): Tool[] {
	const declared = getCurrentTools(context.messages);
	const active = context.activeToolNames;
	if (active === undefined) return declared;
	const activeNames = new Set(active);
	return declared.filter((tool) => activeNames.has(tool.name));
}

/** The conversation as one prompt text, plus what the closing instruction needs to know about it. */
export interface RenderedConversation {
	readonly text: string;
	/** Role of the last non-system message; `toolResult` means the turn continues from tool results. */
	readonly lastRole: string;
}

function flattenText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const raw of content) {
		if (raw === null || typeof raw !== "object") continue;
		const block = raw as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "image") parts.push("[image attached]");
	}
	return parts.join("\n");
}

function renderArguments(value: unknown): string {
	if (value === undefined || value === null) return "{}";
	try {
		return JSON.stringify(value) ?? "{}";
	} catch {
		return "{}";
	}
}

function renderAssistantMessage(message: AssistantMessage, lines: string[]): void {
	for (const block of message.content) {
		if (block.type === "text" && block.text.length > 0) lines.push(`assistant: ${block.text}`);
		else if (block.type === "toolCall")
			lines.push(`assistant tool call ${block.name} ${renderArguments(block.arguments)}`);
	}
}

/**
 * The transcript as `role: text` entries separated by blank lines: system messages are left to
 * the system prompt, assistant tool calls replay as `assistant tool call <name> <json>`, tool
 * results as `tool result for <name>[(error)]: ...`, and an image as `[image attached]` (the
 * lane's models are text-only, so the host's vision delegation describes images before they
 * get here).
 */
export function renderConversation(messages: TranscriptMessages): RenderedConversation {
	const lines: string[] = [];
	let lastRole = "";
	for (const message of messages as readonly Message[]) {
		if (message.role === "system" || message.role === "configurationUpdate") continue;
		lastRole = message.role;
		if (message.role === "assistant") {
			renderAssistantMessage(message, lines);
		} else if (message.role === "toolResult") {
			const isError = message.isError === true ? " (error)" : "";
			lines.push(`tool result for ${message.toolName}${isError}: ${flattenText(message.content)}`);
		} else {
			const text = flattenText(message.content);
			if (text.length > 0) lines.push(`${message.role}: ${text}`);
		}
	}
	return { text: lines.join("\n\n"), lastRole };
}

/** The whole prompt: system prompt, tool list, replayed conversation, and the closing instruction. */
export function buildTask(
	systemPrompt: string | undefined,
	rendered: RenderedConversation,
	tools: readonly Tool[],
): string {
	const instruction = rendered.lastRole === "toolResult" ? CONTINUE_TURN_INSTRUCTION : RESPOND_TO_USER_INSTRUCTION;
	const conversation = rendered.text.length > 0 ? rendered.text : "(empty conversation)";
	const parts: string[] = [systemPrompt ?? "You are a helpful assistant.", "", "---", ""];
	if (tools.length > 0) parts.push(renderToolList(tools), "");
	parts.push("<conversation_history>", conversation + CONVERSATION_HISTORY_CLOSER, "", instruction);
	return parts.join("\n");
}
