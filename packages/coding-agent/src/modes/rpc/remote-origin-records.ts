/**
 * senpi#4324: the records of a connection that declared a `remoteOrigin` speak for another device, not the local
 * interactive user, so each one must match its inbound schema (`validateRpcInboundRecord`, senpi#4957) before it is
 * dispatched. A record without a schema, or one its schema refuses, gets the typed `remote_record_invalid` refusal.
 *
 * A delegated connection is decided by `delegated-connection.ts` instead and is never checked here: senpi#5632 runs a
 * delegated connection's schema-invalid record of a granted class exactly as a local connection does.
 *
 * The check runs before the private MCP presenter handler (`handleMcpForm`, senpi#8326), whose records are checked by
 * `remote-origin-presenter-records.ts`, and before the host core's own intercepts, so a schema-covered record they answer (`drain_if_idle`) is
 * refused before it runs. `begin_handover` has no inbound schema: it is the handover gate's private control record,
 * parsed and refused by `parseBeginHandover` on every connection, and is left to that gate.
 */

import { BEGIN_HANDOVER_COMMAND } from "./host-handover-wire.ts";
import { validateRpcInboundRecord } from "./method-classes-schema.ts";
import type { RpcRemoteOrigin } from "./remote-origin.ts";
import { isPresenterRecordType, validatePresenterRecord } from "./remote-origin-presenter-records.ts";
import type { RpcResponse } from "./rpc-types.ts";

const REMOTE_RECORD_INVALID = "remote_record_invalid";

/** The refusal for `parsed` on a connection that declared `origin` and is not delegated, or undefined to dispatch it. */
export function remoteOriginRecordRefusal(
	parsed: unknown,
	origin: RpcRemoteOrigin | undefined,
	delegated: boolean,
): RpcResponse | undefined {
	if (origin === undefined || delegated) return undefined;
	const record = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	if (record.type === BEGIN_HANDOVER_COMMAND) return undefined;
	const validation = isPresenterRecordType(record.type)
		? validatePresenterRecord(record, record.type)
		: validateRpcInboundRecord(parsed);
	if (validation.ok) return undefined;
	return {
		type: "response",
		...(typeof record.id === "string" ? { id: record.id } : {}),
		command: typeof record.type === "string" ? record.type : "parse",
		success: false,
		error: `${REMOTE_RECORD_INVALID}: ${validation.reason}`,
		errorCode: REMOTE_RECORD_INVALID,
	};
}
