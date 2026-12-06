import type { AssistantMessage, Message, Tool, TranscriptContext, TranscriptMessages } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai";

// Prompt wording adapted from the anthropic-subscription provider's prompt bridge: the closer
// ends the replayed history, and the two instructions differ only in whether a fresh user
// message follows it.
const CONVERSATION_HISTORY_CLOSER = "\n</conversation_history>";
const RESPOND_TO_USER_INSTRUCTION =
	'The above is the conversation history so far, provided as context. Respond as the assistant to the last user message in it. Never emit "USER:" or "ASSISTANT:" labels or continue the transcript.';
const CONTINUE_TURN_INSTRUCTION =
	'You have just received tool results. Your next reply must continue the task with TOOL_CALL lines only (edit, bash, read, ...), in the format shown above the conversation. Do not use any other tool name, do not narrate, and do not stop until the task is done.\n\nThe above is the conversation history so far, provided as context. There is no new user message: the last entries are results of tool calls you made in your current turn, not anything the user sent. Continue that turn as the assistant. Never emit "USER:" or "ASSISTANT:" labels or continue the transcript.';
const TOOL_REMINDER =
	" Reminder: when a tool is needed, your reply is the routing line followed by TOOL_CALL lines, then nothing; your own tools cannot run anything here, so probing them only wastes the turn.";

function renderToolList(tools: readonly Tool[]): string {
	const entries = tools.map((tool) => {
		const parameters = JSON.stringify(tool.parameters ?? { type: "object", properties: {} });
		return `- name: ${tool.name}\n  description: ${tool.description.replace(/\s+/g, " ").trim()}\n  parameters: ${parameters}`;
	});
	return [
		"<tools>",
		"You are the reasoning core of a tool-using agent. You have NO tools of your own: every action is performed by the HOST, which reads your reply and runs the TOOL_CALL lines you write. A reply without a TOOL_CALL line ends the task unfinished. Never describe what you will do: issue the call instead.",
		"",
		"Reply format when a tool is needed (exactly this, one call per line, compact single-line JSON):",
		"",
		"I read this as a file read: I need its contents. I'll stop when I have them.",
		`TOOL_CALL read {"path":"src/main.py"}`,
		"",
		"Example with two calls:",
		"",
		"I read this as running the tests: I need their output. I'll stop when I have it.",
		`TOOL_CALL bash {"command":"python3 -m unittest -q"}`,
		`TOOL_CALL read {"path":"tests/test_x.py"}`,
		"",
		'Tool results come back in your next message as "tool result for <name>: ...". Keep issuing TOOL_CALL lines until the task is complete; only then write the final answer as plain text with no TOOL_CALL lines. Use only the tool names listed here; never invent one.',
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
	const instruction =
		(rendered.lastRole === "toolResult" ? CONTINUE_TURN_INSTRUCTION : RESPOND_TO_USER_INSTRUCTION) +
		(tools.length > 0 ? TOOL_REMINDER : "");
	const conversation = rendered.text.length > 0 ? rendered.text : "(empty conversation)";
	const parts: string[] = [systemPrompt ?? "You are a helpful assistant.", "", "---", ""];
	if (tools.length > 0) parts.push(renderToolList(tools), "");
	parts.push("<conversation_history>", conversation + CONVERSATION_HISTORY_CLOSER, "", instruction);
	return parts.join("\n");
}
