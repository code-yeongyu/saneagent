import { dispatchSessionBinding } from "./session-held.ts";
import type { RouterContext } from "./session-router-context.ts";
import { code, detail, error } from "./session-router-errors.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";

/** Answered when no loaded session can give the read; the host never loads or reopens one for it (senpi#7107). */
export const RPC_ERROR_EXTENSION_RUNTIME_UNAVAILABLE = "extension_runtime_unavailable";

/**
 * `read_extension_state` (senpi#7107): handed to a LOADED session's runner as an unattached read. A named session must
 * already be open; without a name the oldest open session answers, in the registry's open order, so the choice is
 * stable. A parked or unknown session is refused rather than reopened, and the read joins no connection to it.
 */
export async function readExtensionState(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "read_extension_state" }>,
): Promise<RpcResponse | undefined> {
	const target = command.sessionId ?? host.registry.list().find((row) => row.status === "open")?.sessionId;
	const entry = target === undefined ? undefined : host.registry.peek(target);
	if (target === undefined || entry === undefined || entry.speculative || entry.state !== "open")
		return error(command.id, command.type, RPC_ERROR_EXTENSION_RUNTIME_UNAVAILABLE);
	try {
		await dispatchSessionBinding(command, entry, host.bindings.get(target), () => undefined);
		return undefined;
	} catch (cause) {
		return error(command.id, command.type, code(cause), detail(cause));
	}
}
