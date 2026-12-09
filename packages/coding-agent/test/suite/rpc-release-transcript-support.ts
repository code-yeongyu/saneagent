import { SessionManager } from "../../src/core/session-manager.ts";
import { SESSION_RELEASED_ENTRY_TYPE } from "../../src/modes/rpc/session-release.ts";

/** The kinds of the entries written after a session's release record, or `null` when it has none. */
export async function afterReleased(sessionPath: string): Promise<string[] | null> {
	const kinds = (await SessionManager.open(sessionPath).getEntries()).map((entry) =>
		entry.type === "custom"
			? `custom:${entry.customType}`
			: entry.type === "custom_message"
				? `custom_message:${entry.customType}`
				: entry.type === "message"
					? `message:${entry.message.role}`
					: entry.type,
	);
	const index = kinds.indexOf(`custom:${SESSION_RELEASED_ENTRY_TYPE}`);
	return index === -1 ? null : kinds.slice(index + 1);
}
