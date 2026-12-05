/**
 * `attach_session` on a host (senpi#7609): an attach to a session this generation has loaded, then one to a session
 * a draining predecessor still runs (its route, senpi#7098), then one to a session that is only parked on this
 * endpoint. A parked session is loaded once, however many attaches race for it, and the attach then answers as an
 * attach to a loaded session does. An attach naming nothing known keeps its refusal.
 */
import type { RpcAttachmentCommand } from "./attachment-types.ts";
import { hostInstanceId } from "./protocol-identity.ts";
import type { RpcResponse } from "./rpc-types.ts";
import { attachSession } from "./session-attachment-commands.ts";
import type { RouterContext } from "./session-router-context.ts";
import { wakeByDurableId } from "./session-router-dormant.ts";
import { code, error } from "./session-router-errors.ts";

type Attach = Extract<RpcAttachmentCommand, { type: "attach_session" }>;

export async function answerAttachSession(host: RouterContext, command: Attach): Promise<RpcResponse | undefined> {
	const reply = await attachSession(host, command);
	if (reply?.success !== false || (reply.error !== "unknown_session" && reply.error !== "session_identity_mismatch"))
		return reply;
	let routed: RpcResponse;
	try {
		routed = await host.routes.attachByIdentity(command, reply);
	} catch (cause) {
		return error(command.id, command.type, code(cause));
	}
	if (routed !== reply) return routed;
	const self = host.defaults.hostContext?.host_instance ?? hostInstanceId();
	if (command.durableSessionId.length === 0 || (command.expectedHostInstance ?? self) !== self) return reply;
	const sessionId = await wakeByDurableId(host, command.durableSessionId);
	return sessionId === undefined ? reply : attachSession(host, { ...command, sessionId });
}
