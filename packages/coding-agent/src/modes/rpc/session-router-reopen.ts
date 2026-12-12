import type { HandoverParkedEntry } from "./host-handover-parked.ts";
import { parkedOpenCommand } from "./host-handover-parked-open.ts";
import type { RpcResponse } from "./rpc-types.ts";
import type { RouterContext } from "./session-router-context.ts";
import { open } from "./session-router-open.ts";

/**
 * The successor's reopen of a handoff-parked session: the same open as an `open_session`, with no
 * requesting connection and nothing to reply to (senpi#3368). Resolves `undefined` on success and
 * the failure response otherwise, exactly as an open does. A session that was live when its host ended
 * continues as that host left it (senpi#7020); any other park reopens unattended, holding automatic turns. A `wake`
 * is a client asking for the session (senpi#7609): it opens attended and continues, so a park the restore left parked
 * releases the restart's own holds, such as the drain hold a handoff wrote into it, once it loads (senpi#8551).
 */
export function reopenParked(
	host: RouterContext,
	entry: HandoverParkedEntry,
	wake = false,
): Promise<RpcResponse | undefined> {
	const command = parkedOpenCommand(entry);
	const continued = entry.live === true || wake;
	return open(host, continued || wake ? command : { ...command, attended: false }, undefined, {
		reply: false,
		defaults: false,
		contextOverlay: entry.contextOverlay,
		unattached: true,
		...(continued ? { continued: true } : {}),
	});
}
