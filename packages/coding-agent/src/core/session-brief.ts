import type { UserMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "./session-manager.ts";

/**
 * The session's first user message (its brief), which every compaction keeps verbatim (oh-my-openagent#9570).
 * A compaction whose kept window starts after the brief stores it on the entry, so the brief survives every later
 * compaction, file trim, and reopen without depending on the summarizer.
 */
export interface SessionBrief {
	/** Id of the message entry the brief was first written as. */
	entryId: string;
	message: UserMessage;
}

export interface LocatedSessionBrief {
	brief: SessionBrief;
	/** The compaction entry that pins the brief, or the brief's own message entry. */
	holder: SessionEntry;
}

/** Locate the brief on a branch path: the newest compaction's pin, else the path's first user message. */
export function findSessionBrief(path: readonly SessionEntry[]): LocatedSessionBrief | undefined {
	for (let index = path.length - 1; index >= 0; index--) {
		const entry = path[index];
		if (entry.type === "compaction" && entry.firstUserMessage)
			return { brief: entry.firstUserMessage, holder: entry };
	}
	for (let index = 0; index < path.length; index++) {
		const entry = path[index];
		if (entry.type === "message" && entry.message.role === "user") {
			return { brief: { entryId: entry.id, message: entry.message }, holder: entry };
		}
	}
	return undefined;
}
