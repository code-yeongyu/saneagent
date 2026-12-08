import type { AgentMessage } from "../../types.ts";
import type { Entry } from "../session/types.ts";

/**
 * The session's first user message (its brief), which every compaction keeps verbatim (senpi#8307): the newest
 * compaction's pinned copy, else the path's first user message.
 */
export function findSessionBrief(pathEntries: readonly Entry[]): AgentMessage | undefined {
	for (let index = pathEntries.length - 1; index >= 0; index--) {
		const entry = pathEntries[index];
		if (entry?.type === "compaction" && entry.firstUserMessage !== undefined) return entry.firstUserMessage;
	}
	for (const entry of pathEntries) {
		if (entry.type === "message" && entry.message.role === "user") return entry.message;
	}
	return undefined;
}

/** The same message, compared by value: retained tails and durable preparations hold copies. */
export function sameMessage(left: AgentMessage, right: AgentMessage): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}
