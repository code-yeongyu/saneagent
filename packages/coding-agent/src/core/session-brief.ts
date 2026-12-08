import type { UserMessage } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry, SessionEntry } from "./session-manager.ts";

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

/**
 * Locate the brief in a session projection: the first user message the model still sees, either the newest
 * compaction's pin (projected first) or a message entry's own. It is read from the projection, never the raw path,
 * so a message the projection leaves out (a `context_edit` exclusion, a policy-refused turn, senpi#7989) is never
 * pinned back into context.
 */
export function findSessionBrief(entries: readonly ProjectedSessionEntry[]): LocatedSessionBrief | undefined {
	for (const { sourceEntry, messages } of entries) {
		if (!messages.some((message) => message.role === "user")) continue;
		if (sourceEntry.type === "compaction" && sourceEntry.firstUserMessage)
			return { brief: sourceEntry.firstUserMessage, holder: sourceEntry };
		if (sourceEntry.type === "message" && sourceEntry.message.role === "user")
			return { brief: { entryId: sourceEntry.id, message: sourceEntry.message }, holder: sourceEntry };
	}
	return undefined;
}
