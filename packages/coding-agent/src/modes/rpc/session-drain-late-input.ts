import { PreflightAbandonedError } from "./prompt-preflights.ts";
import { RPC_ERROR_HANDOFF_PREFLIGHT_EXPIRED } from "./rpc-error-types.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import { handoffBusy } from "./session-drain.ts";
import { removedSessionDirectories, sessionDirectoryRemovedIn } from "./session-path-on-this-machine.ts";
import type { RouterContext } from "./session-router-context.ts";
import { parkForHandoff, pastHandoffGrace, requestInFlight } from "./session-router-occupancy.ts";

/**
 * senpi#8514: a generation whose drain has outlived its handoff grace starts no new turn. An input that would start one
 * on an idle session it still holds is refused here, before the session sees it, so nothing of it is recorded; and that
 * session is parked at once, so the client's reattach reaches the successor, which already takes new work (senpi#8356).
 * Input into a running turn is not refused: the drain waits for that run anyway.
 */
export function lateTurnRefusal(host: RouterContext, command: RpcCommand): RpcResponse | undefined {
	if (!host.draining || !startsTurn(command) || command.sessionId === undefined || !pastHandoffGrace(host))
		return undefined;
	const { sessionId } = command;
	if (!parkable(host, sessionId)) return undefined;
	void parkRefused(host, sessionId).catch((cause: unknown) => {
		process.stderr.write(`senpi rpc handoff park of refused ${sessionId} failed: ${String(cause)}\n`);
	});
	return {
		id: command.id,
		type: "response",
		command: command.type,
		success: false,
		error: new PreflightAbandonedError().message,
		errorCode: RPC_ERROR_HANDOFF_PREFLIGHT_EXPIRED,
	};
}

type TurnInput = Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" }>;

function startsTurn(command: RpcCommand): command is TurnInput {
	if (command.type === "prompt") return true;
	return (command.type === "steer" || command.type === "follow_up") && command.whenIdle === "start";
}

/** An open session no drain has parked yet, whose turn is not running: the drain would park it as it stands. */
function parkable(host: RouterContext, sessionId: string): boolean {
	const entry = host.registry.peek(sessionId);
	if (entry?.state !== "open" || host.handoffClosed.has(sessionId)) return false;
	return !handoffBusy(entry, sessionId, (_id, cause) => {
		process.stderr.write(`senpi rpc handoff activity of ${sessionId} unreadable, refusing: ${String(cause)}\n`);
	});
}

/**
 * The park a drain pass would make for this session, without waiting for one: a pass can be held for minutes by an open
 * in flight or a stalled host loop. The session must still be quiet once its directory check answers.
 */
async function parkRefused(host: RouterContext, sessionId: string): Promise<void> {
	const sessionPath = host.registry.peek(sessionId)?.sessionPath;
	const removed = await removedSessionDirectories(sessionPath === undefined ? [] : [sessionPath]);
	if (!parkable(host, sessionId) || requestInFlight(host, sessionId)) return;
	const gone = sessionPath !== undefined && sessionDirectoryRemovedIn(removed)(sessionPath);
	parkForHandoff(host, sessionId, gone ? "session_dir_removed" : "handoff_parked");
}
