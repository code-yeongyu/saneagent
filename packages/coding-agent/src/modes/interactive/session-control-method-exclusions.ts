/**
 * The TUI control endpoint's deliberate method-class exclusions (senpi#6160): commands its `get_protocol_info`
 * advertises that the shared `RPC_METHOD_CLASS` table does not classify, each with its recorded reason. The table is
 * the engine's classification of rpc-host record types only (senpi#4319), so a terminal-only command cannot enter it
 * without widening the host's record union, and senpi#4249 R-1b already keeps the presenter client records outside it
 * on purpose (a forwarder that pins the table's digest keeps working). A remote relay that forwards by the table
 * refuses `subscribe` as `method_unclassified`; the five presenter client records are decided by the
 * delegated-connection gate instead (`delegation_not_granted` without the `answer` grant, `delegation_unclassified`
 * for a private type it does not list). Either way, by decision, not by omission.
 *
 * `test/rpc/tui-method-class-coverage.test.ts` fails the moment a command the endpoint advertises is neither
 * classified in the table nor listed here, and the moment a listed command stops being advertised, gains a table
 * entry, or loses its reason.
 */
export const TUI_METHOD_CLASS_EXCLUSIONS: Readonly<Record<string, string>> = {
	// The terminal's own feed subscription: per-connection state, the same rule as the host's
	// subscribe_sessions/unsubscribe_sessions (connection_local) - a forwarder serves the stream itself, so it is
	// never sent on someone else's behalf; the shared table classifies host record types only.
	subscribe: "per-connection feed state, never forwarded on someone else's behalf (the subscribe_sessions rule)",
	// Presenter client records (senpi#4249 R-1b): the delegated-connection gate decides these under the answer
	// grant (delegated-presenter-records.ts), deliberately outside RPC_METHOD_CLASS so the digest a forwarder
	// pins keeps working.
	mcp_presenter_context: "presenter client record: decided by the delegated gate's answer grant, not the shared table",
	mcp_form_presented: "presenter client record: decided by the delegated gate's answer grant, not the shared table",
	mcp_form_response: "presenter client record: decided by the delegated gate's answer grant, not the shared table",
	mcp_form_sync: "presenter client record: decided by the delegated gate's answer grant, not the shared table",
	// A sealed secret answer (senpi#6086): absent from RPC_METHOD_CLASS, admitted as a private record through the
	// delegated gate under the answer grant (delegation_not_granted without it), and then authorized by the presenter
	// authority only for the connection the secret was presented to - a local raiser-lane presenter (docs/rpc.md,
	// Private secret input) or an enrolled same-account sealed holder (docs/rpc.md, Sealed holders).
	mcp_presenter_secret_answer:
		"sealed secret answer: decided by the delegated gate's answer grant, not the shared table; then authorized by the presenter authority only for the connection it was presented to (local presenter or enrolled same-account sealed holder)",
};
