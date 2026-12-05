import type { AgentSession } from "../../core/agent-session.ts";
import type { BackgroundSet } from "../../core/background-set.ts";
import { BACKGROUND_SET_CAPABILITY } from "./custom-capability.ts";
import type { RpcBackgroundSetEvent } from "./rpc-session-event-types.ts";

export function backgroundSetEvent(set: BackgroundSet): RpcBackgroundSetEvent {
	return { type: "background_set", ...set };
}

/**
 * A client that declared `background_set` gets the set once now (its snapshot) and again on every change (senpi#7862);
 * any other client gets nothing. Returns the unsubscribe, or undefined when nothing was subscribed.
 */
export function subscribeBackgroundSet(
	session: AgentSession,
	capabilities: readonly string[] | undefined,
	emit: (event: RpcBackgroundSetEvent) => void,
): (() => void) | undefined {
	if (!capabilities?.includes(BACKGROUND_SET_CAPABILITY)) return undefined;
	emit(backgroundSetEvent(session.backgroundSet));
	return session.onBackgroundSetChange((set) => emit(backgroundSetEvent(set)));
}
