import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isClassifierRefusal } from "@earendil-works/pi-ai";
import type { ContextEditEntryDraft } from "./extensions/types.ts";

function isExchangeMessage(message: AgentMessage): boolean {
	return message.role === "user" || message.role === "assistant" || message.role === "toolResult";
}

/**
 * Indexes of every message in a turn a provider policy refusal ended: from the input that started the turn to the
 * next input, tool calls together with their results. Replaying the refused input makes every later request refused
 * again, on any model (senpi#7989), so no request, compaction or summary may carry it. The refusal is recognized from
 * the recorded message alone, so a session written before the refusal was marked recovers on load.
 */
export function refusedTurnIndexes(messages: readonly AgentMessage[]): ReadonlySet<number> {
	const refused = new Set<number>();
	let turnStart = 0;
	let turnRefused = false;
	const closeTurn = (end: number): void => {
		if (!turnRefused) return;
		for (let index = turnStart; index < end; index++) {
			const message = messages[index];
			if (message && isExchangeMessage(message)) refused.add(index);
		}
	};
	for (const [index, message] of messages.entries()) {
		if (message.role === "user") {
			closeTurn(index);
			turnStart = index;
			turnRefused = false;
		} else if (message.role === "assistant" && isClassifierRefusal(message)) {
			turnRefused = true;
		}
	}
	closeTurn(messages.length);
	return refused;
}

/** The recorded `context_edit` marking each refused-turn message out of model context; the transcript keeps them. */
export function refusedExchangeEdits(
	messages: readonly AgentMessage[],
	entryIdOf: (message: AgentMessage) => string | undefined,
): ContextEditEntryDraft[] {
	return [...refusedTurnIndexes(messages)].flatMap((index) => {
		const message = messages[index];
		const targetId = message === undefined ? undefined : entryIdOf(message);
		return targetId === undefined ? [] : [{ type: "context_edit", targetId, replacement: null }];
	});
}
