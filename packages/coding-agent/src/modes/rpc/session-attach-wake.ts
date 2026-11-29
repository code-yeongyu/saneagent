/**
 * `attach_session` on a host (senpi#7609): an attach to a session this generation has loaded, then one to a session
 * a draining predecessor still runs (its route, senpi#7098), then one to a session that is only parked on this
 * endpoint. A parked session is loaded once, however many attaches race for it, and the attach then answers as an
 * attach to a loaded session does. An attach naming nothing known keeps its refusal.
 */
import type { RpcAttachmentCommand } from "./attachment-types.ts";
import { readHandoverParkedSessions } from "./host-handover-parked.ts";
import { residentWriterProbe } from "./host-handover-resident-writer.ts";
import { hostInstanceId } from "./protocol-identity.ts";
import type { RpcResponse } from "./rpc-types.ts";
import { attachSession } from "./session-attachment-commands.ts";
import type { RouterContext } from "./session-router-context.ts";
import { code, error } from "./session-router-errors.ts";
import { reopenParked } from "./session-router-open.ts";

type Attach = Extract<RpcAttachmentCommand, { type: "attach_session" }>;

/** The wakes in flight on each host, by durable session id: a racing attach joins the open already running. */
const wakes = new WeakMap<RouterContext, Map<string, Promise<string | undefined>>>();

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
	const sessionId = await wakeParked(host, command);
	return sessionId === undefined ? reply : attachSession(host, { ...command, sessionId });
}

/** The handle of the parked session `command` names once it is loaded here; undefined when it names no park. */
function wakeParked(host: RouterContext, command: Attach): Promise<string | undefined> {
	const dir = host.handoverParkedDir;
	const self = host.defaults.hostContext?.host_instance ?? hostInstanceId();
	if (
		dir === undefined ||
		command.durableSessionId.length === 0 ||
		(command.expectedHostInstance !== undefined && command.expectedHostInstance !== self)
	)
		return Promise.resolve(undefined);
	let inFlight = wakes.get(host);
	if (inFlight === undefined) {
		inFlight = new Map();
		wakes.set(host, inFlight);
	}
	const running = inFlight.get(command.durableSessionId);
	if (running !== undefined) return running;
	const woken = load(host, dir, command.durableSessionId).finally(() => inFlight.delete(command.durableSessionId));
	inFlight.set(command.durableSessionId, woken);
	return woken;
}

/**
 * A client asking for the session is an attended open, never a continued restore (`reopenParked`'s `wake`). A park
 * whose resident writer still runs is that process's session, not one to load here.
 */
async function load(host: RouterContext, dir: string, durableSessionId: string): Promise<string | undefined> {
	const park = (await readHandoverParkedSessions(dir)).find((entry) => entry.durableSessionId === durableSessionId);
	if (park === undefined) return undefined;
	if (park.residentWriter !== undefined && (await residentWriterProbe()(park.residentWriter))) return undefined;
	const refused = await reopenParked(host, park, true);
	if (refused !== undefined) {
		const why = refused.success === false ? refused.error : "open_failed";
		process.stderr.write(`senpi rpc attach could not load parked session ${park.sessionPath}: ${why}\n`);
		return undefined;
	}
	return host.registry.list().find((row) => row.durableSessionId === durableSessionId)?.sessionId;
}
