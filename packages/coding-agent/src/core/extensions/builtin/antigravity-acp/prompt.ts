import { createHash } from "node:crypto";
import type { ImageContent, Message, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AcpContentBlock } from "./acp-client.ts";

const IMAGE_OMITTED = "[image omitted: text digest]";

const BOOTSTRAP_INTRO = "The conversation so far (replayed by senpi; do not answer it, only use it as context):\n\n";
const NEW_MESSAGE_HEADER = "\n\nNew message (answer this):\n\n";

// Keep bootstrap history safely compact so trailing prompt and images fit well inside agy limits.
const MAX_BOOTSTRAP_CHARS = 120_000;
const MAX_HISTORY_TOOL_RESULT_CHARS = 1_500;
const MAX_HISTORY_TOOL_CALL_ARGS_CHARS = 600;
const MAX_HISTORY_TEXT_CHARS = 6_000;
const MAX_HISTORY_IMAGES = 8;
const MAX_HISTORY_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_BUDGET_EQUIVALENT_CHARS = 256;

export type PromptRenderOptions = {
	readonly formatToolResultContent?: (message: ToolResultMessage) => readonly (TextContent | ImageContent)[];
};

export function renderMessagesAsText(messages: readonly Message[]): string {
	const blocks: string[] = [];
	for (const message of messages) {
		blocks.push(...renderMessageBlocks(message, false));
	}
	return blocks.join("\n");
}

export function renderUserTurn(messages: readonly Message[]): string {
	const only = messages.length === 1 ? messages[0] : undefined;
	if (only !== undefined && only.role === "user") return userBodyText(only.content);
	return renderMessagesAsText(messages);
}

export function renderUserTurnBlocks(messages: readonly Message[], options?: PromptRenderOptions): AcpContentBlock[] {
	const blocks: AcpContentBlock[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			appendTextAndImageBlocks(blocks, message.content);
			continue;
		}
		if (message.role === "toolResult") {
			const header = `<tool_result name="${escapeAttribute(message.toolName)}" error="${message.isError ? "true" : "false"}">\n`;
			appendTextBlock(blocks, header);
			const content = options?.formatToolResultContent ? options.formatToolResultContent(message) : message.content;
			appendTextAndImageBlocks(blocks, content);
			appendTextBlock(blocks, "\n</tool_result>");
			continue;
		}
		const text = renderMessageBlocks(message, false).join("\n");
		if (text.length > 0) appendTextBlock(blocks, text);
	}
	if (blocks.length === 0) blocks.push({ type: "text", text: "" });
	return blocks;
}

export function renderBootstrap(
	history: readonly Message[],
	newMessages: readonly Message[],
	options?: PromptRenderOptions,
): string {
	const newTurnText = renderUserTurn(newMessages);
	if (history.length === 0) return newTurnText;

	const historyText = renderBudgetedHistoryText(history, newTurnText.length, options);
	return `${BOOTSTRAP_INTRO}${historyText}${NEW_MESSAGE_HEADER}${newTurnText}`;
}

export function renderBootstrapBlocks(
	history: readonly Message[],
	newMessages: readonly Message[],
	options?: PromptRenderOptions,
): AcpContentBlock[] {
	const newBlocks = renderUserTurnBlocks(newMessages, options);
	if (history.length === 0) return newBlocks;

	const newTextLength = newBlocks.reduce(
		(sum, b) => sum + (b.type === "text" ? b.text.length : IMAGE_BUDGET_EQUIVALENT_CHARS),
		0,
	);
	const blocks = renderBudgetedHistoryBlocks(history, newTextLength, options);
	appendTextBlock(blocks, NEW_MESSAGE_HEADER, "");
	for (const block of newBlocks) {
		if (block.type === "text") {
			appendTextBlock(blocks, block.text, "");
		} else {
			blocks.push(block);
		}
	}
	return blocks;
}

export function renderLateToolResultBlocks(
	results: readonly ToolResultMessage[],
	steering: readonly Message[],
	options?: { readonly reason?: "timeout" | "config-refresh" } & PromptRenderOptions,
): AcpContentBlock[] {
	const intro =
		options?.reason === "config-refresh"
			? "Results for your earlier host tool call(s) (the host tool list was refreshed; call any newly activated tools via their mcp_senpi-host_<name> names):\n\n"
			: "Results for your earlier host tool call(s) whose MCP wait timed out while senpi finished running them:\n\n";
	const blocks: AcpContentBlock[] = [
		{
			type: "text",
			text: intro,
		},
	];
	for (const result of results) {
		const name = escapeAttribute(result.toolName);
		const id = escapeAttribute(result.toolCallId);
		const err = result.isError ? "true" : "false";
		appendTextBlock(blocks, `<tool_result id="${id}" name="${name}" error="${err}">\n`, "");
		const content = options?.formatToolResultContent ? options.formatToolResultContent(result) : result.content;
		appendTextAndImageBlocks(blocks, content);
		appendTextBlock(blocks, "\n</tool_result>\n", "");
	}
	if (steering.length > 0) {
		appendTextBlock(blocks, "\n[message from the user while the tool ran]\n", "");
		for (const block of renderUserTurnBlocks(steering, options)) {
			if (block.type === "text") appendTextBlock(blocks, block.text, "");
			else blocks.push(block);
		}
	}
	return blocks;
}

function historyBudgetFor(reservedChars: number): number {
	const overhead = BOOTSTRAP_INTRO.length + NEW_MESSAGE_HEADER.length + 128;
	return Math.max(0, MAX_BOOTSTRAP_CHARS - reservedChars - overhead);
}

function totalBlocksCost(entries: readonly (readonly AcpContentBlock[])[]): number {
	let total = 0;
	for (let index = 0; index < entries.length; index += 1) {
		if (index > 0) total += 1;
		total += blocksCost(entries[index] ?? []);
	}
	return total;
}

function blocksCost(blocks: readonly AcpContentBlock[]): number {
	let cost = 0;
	for (const block of blocks) {
		cost += block.type === "text" ? block.text.length : IMAGE_BUDGET_EQUIVALENT_CHARS;
	}
	return cost;
}

function renderBudgetedHistoryText(
	history: readonly Message[],
	reservedChars: number,
	options?: PromptRenderOptions,
): string {
	const historyBudget = historyBudgetFor(reservedChars);
	if (historyBudget <= 0) {
		return `[... ${history.length} earlier messages omitted to stay within agy input limit ...]`;
	}

	const fullHistory: string[] = [];
	let fullChars = 0;
	for (const message of history) {
		const rendered = renderMessageBlocks(message, false, options).join("\n");
		if (rendered.length === 0) continue;
		fullChars += rendered.length + (fullHistory.length > 0 ? 1 : 0);
		fullHistory.push(rendered);
	}
	if (fullChars <= historyBudget) {
		return fullHistory.join("\n");
	}

	const compactHistory: string[] = [];
	for (const message of history) {
		const compact = renderMessageBlocks(message, true, options).join("\n");
		if (compact.length > 0) compactHistory.push(compact);
	}

	const keptReversed: string[] = [];
	let used = 0;
	let omitted = 0;
	for (let index = compactHistory.length - 1; index >= 0; index -= 1) {
		const block = compactHistory[index];
		if (block === undefined) continue;
		const cost = block.length + (keptReversed.length > 0 ? 1 : 0);
		if (used + cost > historyBudget) {
			omitted = index + 1;
			break;
		}
		keptReversed.push(block);
		used += cost;
	}
	keptReversed.reverse();
	const prefix = omitted > 0 ? `[... ${omitted} earlier messages omitted to stay within agy input limit ...]\n` : "";
	return `${prefix}${keptReversed.join("\n")}`;
}

function renderBudgetedHistoryBlocks(
	history: readonly Message[],
	reservedChars: number,
	options?: PromptRenderOptions,
): AcpContentBlock[] {
	const historyBudget = historyBudgetFor(reservedChars);
	if (historyBudget <= 0) {
		return [
			{
				type: "text",
				text: `${BOOTSTRAP_INTRO}[... ${history.length} earlier messages omitted to stay within agy input limit ...]`,
			},
		];
	}

	const fullEntries = renderHistoryMessageEntries(history, false, options);
	let keptEntries: AcpContentBlock[][];
	let omitted = 0;
	if (totalBlocksCost(fullEntries) <= historyBudget) {
		keptEntries = fullEntries;
	} else {
		const compactEntries = renderHistoryMessageEntries(history, true, options);
		const keptReversed: AcpContentBlock[][] = [];
		let used = 0;
		for (let index = compactEntries.length - 1; index >= 0; index -= 1) {
			const entry = compactEntries[index];
			if (entry === undefined) continue;
			const cost = blocksCost(entry) + (keptReversed.length > 0 ? 1 : 0);
			if (used + cost > historyBudget) {
				omitted = index + 1;
				break;
			}
			keptReversed.push(entry);
			used += cost;
		}
		keptReversed.reverse();
		keptEntries = keptReversed;
	}

	const boundedEntries = applyHistoryImageLimits(keptEntries);
	const prefix = omitted > 0 ? `[... ${omitted} earlier messages omitted to stay within agy input limit ...]\n` : "";
	const blocks: AcpContentBlock[] = [{ type: "text", text: `${BOOTSTRAP_INTRO}${prefix}` }];
	for (let index = 0; index < boundedEntries.length; index += 1) {
		const entry = boundedEntries[index];
		if (entry === undefined) continue;
		const separator = index > 0 ? "\n" : "";
		let firstInEntry = true;
		for (const block of entry) {
			if (block.type === "text") {
				appendTextBlock(blocks, block.text, firstInEntry ? separator : "");
			} else {
				if (firstInEntry && separator) appendTextBlock(blocks, separator, "");
				blocks.push(block);
			}
			firstInEntry = false;
		}
	}
	return blocks;
}

function renderHistoryMessageEntries(
	history: readonly Message[],
	compact: boolean,
	options?: PromptRenderOptions,
): AcpContentBlock[][] {
	const entries: AcpContentBlock[][] = [];
	for (const message of history) {
		const entry = renderHistoryMessageAsBlocks(message, compact, options);
		if (entry.length > 0) entries.push(entry);
	}
	return entries;
}

function renderHistoryMessageAsBlocks(
	message: Message,
	compact: boolean,
	options?: PromptRenderOptions,
): AcpContentBlock[] {
	switch (message.role) {
		case "user":
			return renderTaggedContentBlocks(
				"<user>\n",
				"\n</user>",
				message.content,
				compact ? MAX_HISTORY_TEXT_CHARS : undefined,
			);
		case "toolResult": {
			const name = escapeAttribute(message.toolName);
			const error = message.isError ? "true" : "false";
			const content = options?.formatToolResultContent ? options.formatToolResultContent(message) : message.content;
			return renderTaggedContentBlocks(
				`<tool_result name="${name}" error="${error}">\n`,
				"\n</tool_result>",
				content,
				compact ? MAX_HISTORY_TOOL_RESULT_CHARS : undefined,
			);
		}
		case "assistant": {
			const text = renderAssistant(message, compact).join("\n");
			return text.length > 0 ? [{ type: "text", text }] : [];
		}
		case "system":
		case "configurationUpdate":
			return [];
		default:
			return [];
	}
}

function renderTaggedContentBlocks(
	openTag: string,
	closeTag: string,
	content: string | readonly (TextContent | ImageContent)[],
	maxTextChars: number | undefined,
): AcpContentBlock[] {
	if (typeof content === "string") {
		const body = maxTextChars !== undefined ? clip(content, maxTextChars) : content;
		return [{ type: "text", text: `${openTag}${body}${closeTag}` }];
	}
	const blocks: AcpContentBlock[] = [{ type: "text", text: openTag }];
	let remainingTextBudget = maxTextChars;
	let wrotePart = false;
	for (const part of content) {
		if (part.type === "text") {
			let text = part.text;
			if (remainingTextBudget !== undefined) {
				if (remainingTextBudget <= 0) continue;
				if (text.length > remainingTextBudget) {
					text = clip(text, remainingTextBudget);
					remainingTextBudget = 0;
				} else {
					remainingTextBudget -= text.length;
				}
			}
			appendTextBlock(blocks, text, wrotePart ? "\n" : "");
			wrotePart = true;
		} else if (part.type === "image") {
			if (wrotePart) appendTextBlock(blocks, "\n", "");
			blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
			wrotePart = true;
		}
	}
	appendTextBlock(blocks, closeTag, "");
	return blocks;
}

function applyHistoryImageLimits(entries: readonly (readonly AcpContentBlock[])[]): AcpContentBlock[][] {
	let keptImages = 0;
	let keptBytes = 0;
	const keepFlags: boolean[][] = entries.map((entry) => entry.map(() => false));
	for (let entryIndex = entries.length - 1; entryIndex >= 0; entryIndex -= 1) {
		const entry = entries[entryIndex];
		const flags = keepFlags[entryIndex];
		if (entry === undefined || flags === undefined) continue;
		for (let blockIndex = entry.length - 1; blockIndex >= 0; blockIndex -= 1) {
			const block = entry[blockIndex];
			if (block?.type !== "image") continue;
			const size = block.data.length;
			if (keptImages < MAX_HISTORY_IMAGES && keptBytes + size <= MAX_HISTORY_IMAGE_BYTES) {
				flags[blockIndex] = true;
				keptImages += 1;
				keptBytes += size;
			}
		}
	}

	return entries.map((entry, entryIndex) => {
		const out: AcpContentBlock[] = [];
		const flags = keepFlags[entryIndex];
		for (let blockIndex = 0; blockIndex < entry.length; blockIndex += 1) {
			const block = entry[blockIndex];
			if (block === undefined) continue;
			if (block.type === "image" && !flags?.[blockIndex]) {
				appendTextBlock(out, imageDigestMarker(block), "");
			} else if (block.type === "text") {
				appendTextBlock(out, block.text, "");
			} else {
				out.push(block);
			}
		}
		return out;
	});
}

function appendTextBlock(blocks: AcpContentBlock[], text: string, separator = "\n"): void {
	if (!text) return;
	const last = blocks[blocks.length - 1];
	if (last?.type === "text") {
		const sep = last.text.length > 0 ? separator : "";
		blocks[blocks.length - 1] = { type: "text", text: `${last.text}${sep}${text}` };
		return;
	}
	blocks.push({ type: "text", text });
}

function appendTextAndImageBlocks(
	blocks: AcpContentBlock[],
	content: string | readonly (TextContent | ImageContent)[],
): void {
	if (typeof content === "string") {
		appendTextBlock(blocks, content);
		return;
	}
	for (const part of content) {
		if (part.type === "text") {
			appendTextBlock(blocks, part.text);
		} else if (part.type === "image") {
			blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
}

function renderMessageBlocks(message: Message, compact: boolean, options?: PromptRenderOptions): readonly string[] {
	switch (message.role) {
		case "user": {
			const text = userBodyText(message.content);
			return [`<user>\n${compact ? clip(text, MAX_HISTORY_TEXT_CHARS) : text}\n</user>`];
		}
		case "assistant":
			return renderAssistant(message, compact);
		case "toolResult":
			return [renderToolResult(message, compact, options)];
		case "system":
		case "configurationUpdate":
			return [];
		default:
			return [];
	}
}

function userBodyText(content: string | readonly (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return textAndImageText(content);
}

function imageDigestMarker(block: { readonly data: string; readonly mimeType: string }): string {
	const digest = createHash("sha256").update(block.data, "utf8").digest("hex").slice(0, 12);
	return `${IMAGE_OMITTED}:${block.mimeType}:${digest}`;
}

function textAndImageText(blocks: readonly (TextContent | ImageContent)[]): string {
	const parts: string[] = [];
	for (const block of blocks) {
		if (block.type === "text") {
			parts.push(block.text);
		} else if (block.type === "image") {
			parts.push(imageDigestMarker(block));
		}
	}
	return parts.join("\n");
}

function renderAssistant(message: Extract<Message, { role: "assistant" }>, compact: boolean): readonly string[] {
	const blocks: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") {
			const text = compact ? clip(block.text, MAX_HISTORY_TEXT_CHARS) : block.text;
			blocks.push(`<assistant>\n${text}\n</assistant>`);
		} else if (block.type === "toolCall") {
			const name = escapeAttribute(block.name);
			const rawArgs = JSON.stringify(block.arguments);
			const args = compact ? clip(rawArgs, MAX_HISTORY_TOOL_CALL_ARGS_CHARS) : rawArgs;
			blocks.push(`<tool_call name="${name}">\n${args}\n</tool_call>`);
		}
	}
	return blocks;
}

function renderToolResult(
	message: Extract<Message, { role: "toolResult" }>,
	compact: boolean,
	options?: PromptRenderOptions,
): string {
	const name = escapeAttribute(message.toolName);
	const error = message.isError ? "true" : "false";
	const content = options?.formatToolResultContent ? options.formatToolResultContent(message) : message.content;
	const rawBody = textAndImageText(content);
	const body = compact ? clip(rawBody, MAX_HISTORY_TOOL_RESULT_CHARS) : rawBody;
	return `<tool_result name="${name}" error="${error}">\n${body}\n</tool_result>`;
}

function clip(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const omitted = value.length - maxChars;
	const head = Math.floor(maxChars * 0.75);
	const tail = maxChars - head;
	return `${value.slice(0, head)}\n[... ${omitted} chars omitted ...]\n${value.slice(value.length - tail)}`;
}

function escapeAttribute(value: string): string {
	return value.split("&").join("&amp;").split('"').join("&quot;").split("<").join("&lt;");
}
