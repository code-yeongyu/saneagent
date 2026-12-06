import type { AssistantMessage, AssistantMessageEventStream, ThinkingContent } from "@earendil-works/pi-ai";
import type { AcpSessionUpdate } from "../acp/protocol.ts";
import { credentialMask } from "./redaction.ts";

/**
 * The turn's live view: every `session/update` (the agent's thoughts, reply chunks, its own
 * refused tool attempts) and every lane note, in one thinking block as it arrives, with the
 * forwarded credential masked before any of it leaves the turn. The final text and the
 * TOOL_CALL parse still come from the whole reply of the last attempt.
 */
export function createLiveView(
	stream: AssistantMessageEventStream,
	output: AssistantMessage,
	input: { readonly credential: string | undefined; readonly onTransportActivity: (() => void) | undefined },
) {
	let thinkingIndex: number | undefined;
	let thinkingClosed = false;
	let lastKind = "";
	let agentToolCalls = 0;
	const toolTitles = new Map<string, string>();
	const masker = credentialMask(input.credential);
	const emit = (piece: string): void => {
		if (thinkingClosed || piece.length === 0) return;
		const text = thinkingIndex === undefined ? piece.replace(/^\n+/, "") : piece;
		if (text.length === 0) return;
		if (thinkingIndex === undefined) {
			output.content.push({ type: "thinking", thinking: "" });
			thinkingIndex = output.content.length - 1;
			stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: output });
		}
		(output.content[thinkingIndex] as ThinkingContent).thinking += text;
		stream.push({ type: "thinking_delta", contentIndex: thinkingIndex, delta: text, partial: output });
	};
	const show = (piece: string): void => emit(masker.push(piece));
	return {
		mask: masker.mask,
		maskArguments: masker.maskArguments,
		/** Agent tool calls attempted since the last `beginAttempt`, all refused: the turn went to its disabled built-ins. */
		get agentToolCalls(): number {
			return agentToolCalls;
		},
		// Real ACP traffic, not a timer, feeds the host's idle watchdog; a silent stretch is
		// bounded by the attempt deadline, under the host's own idle bound.
		onUpdate(update: AcpSessionUpdate): void {
			input.onTransportActivity?.();
			const kind = update.sessionUpdate ?? "";
			if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
				const text = update.content?.text;
				if (typeof text !== "string" || text.length === 0) return;
				if (kind !== lastKind) show(kind === "agent_thought_chunk" ? "\n\n[vibe thinking] " : "\n\n[vibe reply] ");
				lastKind = kind;
				show(text);
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				const id = update.toolCallId ?? "";
				if (kind === "tool_call") agentToolCalls++;
				if (update.title !== undefined) toolTitles.set(id, update.title);
				if (kind === "tool_call_update" && update.status !== "failed" && update.status !== "completed") return;
				lastKind = kind;
				show(
					`\n[vibe tool] ${toolTitles.get(id) ?? id}${update.status === undefined ? "" : ` (${update.status})`}`,
				);
			}
		},
		/** Forgets the agent's refused tool calls: a new attempt starts from zero. */
		beginAttempt(): void {
			agentToolCalls = 0;
		},
		/** A lane note, labeled apart from whatever kind of update came last. */
		note(piece: string): void {
			lastKind = "";
			show(piece);
		},
		close(): void {
			if (thinkingClosed) return;
			emit(masker.finish());
			thinkingClosed = true;
			if (thinkingIndex === undefined) return;
			const content = (output.content[thinkingIndex] as ThinkingContent).thinking;
			stream.push({ type: "thinking_end", contentIndex: thinkingIndex, content, partial: output });
		},
	};
}
