/**
 * Private presenter records and presenter control discovery on the delegated-connection gate (senpi#4249 R-1b d1,
 * d2). Outside `RPC_METHOD_CLASS`, so its digest is unchanged: a forwarder that pins it keeps working.
 */
import type { RpcMethodClass } from "./method-classes.ts";
import type { DelegationVerdict } from "./delegation-wire.ts";

export const PRESENTER_CONTROL_INFO_COMMAND = "mcp_presenter_control_info";

const SECRET_ANSWER = "mcp_presenter_secret_answer";

/**
 * The presenter client records the private handler takes (`session-event-writer-presenters.ts`,
 * `mcp-presenter-forms.ts`), the sealed secret answer included (senpi#6086).
 */
export const PRESENTER_CLIENT_RECORDS: ReadonlySet<string> = new Set([
	"mcp_presenter_context",
	"mcp_form_presented",
	"mcp_form_response",
	"mcp_form_sync",
	SECRET_ANSWER,
]);

/**
 * The reply type a private record's sender routes: a sealed-secret holder reads only `mcp_presenter_secret_reply`,
 * so a refused secret answer is written in that type (senpi#6086); everything else keeps `mcp_form_reply`.
 */
export function privateReplyType(record: unknown): "mcp_presenter_secret_reply" | "mcp_form_reply" {
	const type = typeof record === "object" && record !== null ? Reflect.get(record, "type") : undefined;
	return type === SECRET_ANSWER ? "mcp_presenter_secret_reply" : "mcp_form_reply";
}

/** A type a forwarder routes as private: its answer is always the private reply shape on a delegated connection. */
export function isPrivatePresenterType(type: unknown): type is string {
	return typeof type === "string" && (type.startsWith("mcp_form_") || type.startsWith("mcp_presenter_"));
}

export function privatePresenterVerdict(
	type: string,
	id: string | undefined,
	granted: ReadonlySet<RpcMethodClass>,
): DelegationVerdict {
	if (type === PRESENTER_CONTROL_INFO_COMMAND) return { kind: "private", id, error: "presenter_not_authorized" };
	if (!PRESENTER_CLIENT_RECORDS.has(type)) return { kind: "private", id, error: "delegation_unclassified" };
	if (!granted.has("answer")) return { kind: "private", id, error: "delegation_not_granted" };
	return { kind: "presenter", id };
}
