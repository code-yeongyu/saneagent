import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextEditEntryDraft } from "./extensions/types.ts";

/**
 * Context edits that leave a policy-refused exchange out of every later request: the input that started the turn
 * through the refusal, tool calls together with their results. Carrying the refused input forward makes every later
 * turn refused again, on any model (senpi#7989). The entries stay in the transcript; a `context_edit` only changes
 * what projection, compaction and resume send to the model.
 */
export function refusedExchangeEdits(
	messages: readonly AgentMessage[],
	refusal: AgentMessage,
	entryIdOf: (message: AgentMessage) => string | undefined,
): ContextEditEntryDraft[] {
	const end = messages.lastIndexOf(refusal);
	if (end < 0) return [];
	const input = messages.slice(0, end + 1).findLastIndex((message) => message.role === "user");
	return messages.slice(input < 0 ? end : input, end + 1).flatMap((message) => {
		const targetId =
			message.role === "user" || message.role === "assistant" || message.role === "toolResult"
				? entryIdOf(message)
				: undefined;
		return targetId === undefined ? [] : [{ type: "context_edit", targetId, replacement: null }];
	});
}
