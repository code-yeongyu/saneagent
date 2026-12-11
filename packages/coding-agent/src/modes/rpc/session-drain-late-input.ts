import { PreflightAbandonedError } from "./prompt-preflights.ts";
import { RPC_ERROR_HANDOFF_PREFLIGHT_EXPIRED } from "./rpc-error-types.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import { handoffBusy } from "./session-drain.ts";
import type { RouterContext } from "./session-router-context.ts";
import { pastHandoffGrace } from "./session-router-occupancy.ts";

/**
 * senpi#8514: a generation whose drain has outlived its handoff grace starts no new turn. An input that would start one
 * on an idle session it still holds is refused here, before the session sees it, so nothing of it is recorded; and the
 * next drain pass parks that session even while an open holds the rest of the drain back, so the client's reattach
 * reaches the successor, which already takes new work (senpi#8356).
 * Input into a running turn is not refused: the drain waits for that run anyway.
 */
export function lateTurnRefusal(host: RouterContext, command: RpcCommand): RpcResponse | undefined {
	if (!host.draining || !startsTurn(command) || command.sessionId === undefined || !pastHandoffGrace(host))
		return undefined;
	const { sessionId } = command;
	if (!parkable(host, sessionId)) return undefined;
	host.refusedParks.add(sessionId);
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
