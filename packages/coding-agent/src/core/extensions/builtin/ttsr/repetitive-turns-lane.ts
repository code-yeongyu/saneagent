import type { HistoryReducer } from "../../../session-history-reduce.ts";
import {
	isNearDuplicateOfPreviousTurn,
	normalizeTurnText,
	REPETITIVE_TURNS_MIN_NORMALIZED_CHARS,
	REPETITIVE_TURNS_RULE_NAME,
} from "./detectors/repetitive-turns.ts";

export function collectAssistantText(message: { readonly content: unknown }): string | null {
	if (!Array.isArray(message.content)) return null;
	let combined = "";
	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if (!("type" in block) || block.type !== "text") continue;
		const value: unknown = Reflect.get(block, "text");
		if (typeof value === "string") combined += value;
	}
	return combined.length > 0 ? combined : null;
}

/** Whether an assistant message called a tool: the agent acted instead of only reporting (senpi#4537). */
export function hasToolCall(message: { readonly content: unknown }): boolean {
	if (!Array.isArray(message.content)) return false;
	return message.content.some(
		(block: unknown) => typeof block === "object" && block !== null && "type" in block && block.type === "toolCall",
	);
}

const RESTORED_TURN_LIMIT = 8;

/**
 * The text-only replies since the agent last called a tool, the window the cross-turn lane restores and compares
 * within (senpi#4537). An aborted or failed reply never completed, so it is skipped. Folded, so a rebuilt extension
 * reads only the entries appended since instead of the whole history (senpi#7607).
 */
export const persistedAssistantTexts: HistoryReducer<string[]> = {
	initial: () => [],
	add: (texts, entry) => {
		if (entry.type !== "message" || entry.message.role !== "assistant") return texts;
		if (entry.message.stopReason === "aborted" || entry.message.stopReason === "error") return texts;
		if (hasToolCall(entry.message)) {
			texts.length = 0;
			return texts;
		}
		const text = collectAssistantText(entry.message);
		if (text === null) return texts;
		texts.push(text);
		if (texts.length > RESTORED_TURN_LIMIT) texts.shift();
		return texts;
	},
};

/**
 * Compares each completed text-only reply with the previous one. The rule is for a model that repeats its status
 * instead of acting, so a reply that calls a tool resets the comparison: summaries separated by real work are
 * progress reports, however similar their format (senpi#4537). The verdict comes after the reply has completed;
 * the lane never cuts a reply off mid-stream.
 */
export class RepetitiveTurnsLane {
	#previous: string | null = null;
	#enabled = true;

	configure(disabledRules: ReadonlySet<string>): void {
		this.#enabled = !disabledRules.has(REPETITIVE_TURNS_RULE_NAME);
	}

	resetSession(): void {
		this.#previous = null;
	}

	restoreFromHistory(assistantTexts: readonly string[]): void {
		for (const text of assistantTexts) {
			this.#previous = normalizeTurnText(text);
		}
	}

	noteToolWork(): void {
		this.#previous = null;
	}

	/** Records a completed text-only reply; true when it near-duplicates the previous one with no tool work between. */
	completeTurn(turnText: string): boolean {
		const candidate = normalizeTurnText(turnText);
		const previous = this.#previous;
		this.#previous = candidate;
		if (!this.#enabled || previous === null) return false;
		return (
			candidate.length >= REPETITIVE_TURNS_MIN_NORMALIZED_CHARS && isNearDuplicateOfPreviousTurn(candidate, previous)
		);
	}
}
