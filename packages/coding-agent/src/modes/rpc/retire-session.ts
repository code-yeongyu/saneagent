/**
 * `retire_session` (oh-my-openagent#15268): retires a session this host holds only as a file, by its durable id, without
 * opening it, so a controller on another device can retire a thread nothing runs. A session an engine of this host holds
 * is refused `session_live`: the caller closes it with `close_session { retire: true }`, which drains its turn first.
 */
import { readSessionRetirement, recordRetirement, RetirementFault } from "../../core/session-retirement.ts";
import { FindSessionTooManyError, findSessionFile, type FindSessionPort } from "./find-session.ts";
import type { RpcResponse } from "./rpc-types.ts";

function refusal(id: string | undefined, code: string, detail: Readonly<Record<string, unknown>>): RpcResponse {
	return {
		id,
		type: "response",
		command: "retire_session",
		success: false,
		error: code,
		errorCode: code,
		errorData: detail,
	};
}

const live = (id: string | undefined): RpcResponse =>
	refusal(id, "session_live", { detail: "An engine of this host holds the session; close it with retire: true." });

export async function retireSessionById(
	port: FindSessionPort,
	command: { readonly id?: string; readonly durableSessionId?: unknown },
): Promise<RpcResponse> {
	const durableSessionId = command.durableSessionId;
	if (typeof durableSessionId !== "string" || durableSessionId.trim() === "")
		return refusal(command.id, "invalid_argument", {
			detail: "retire_session needs durableSessionId, the session's own id.",
		});
	const agentDir = port.agentDir;
	if (agentDir === undefined)
		return refusal(command.id, "retire_session_unsupported", { detail: "This host keeps no session files." });
	try {
		const held = await findSessionFile({ agentDir, durableSessionId, hosted: port.hosted() });
		if ("ambiguous" in held)
			return refusal(command.id, "session_ambiguous", { detail: "Two session files of this host carry that id." });
		if ("unknown" in held)
			return refusal(command.id, "session_not_found", { detail: "No session file of this host carries that id." });
		if (held.found.open) return live(command.id);
		const previous = await readSessionRetirement(agentDir, durableSessionId);
		const retirement = await recordRetirement(agentDir, durableSessionId, "requested");
		// An open admitted before the mark holds the identity lock until it is resident; it is live now, not file-only.
		if (port.hosted().some((row) => row.durableSessionId === durableSessionId)) return live(command.id);
		return {
			id: command.id,
			type: "response",
			command: "retire_session",
			success: true,
			data: { retirement, alreadyRetired: previous !== undefined },
		};
	} catch (cause) {
		if (cause instanceof RetirementFault) return refusal(command.id, cause.code, cause.detail);
		if (cause instanceof FindSessionTooManyError) return refusal(command.id, cause.code, { detail: cause.message });
		throw cause;
	}
}
