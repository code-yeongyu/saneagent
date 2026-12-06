/**
 * Exhaustive handover-limit decision table over every RPC method (omo#10091 R2).
 *
 * Once a superseded generation passes its handover drain limit, it must never start a new turn or
 * host-mutating work, while reads, aborts, queue inspection and input into an ALREADY-RUNNING turn
 * still pass. Placing every `RpcMethodType` in one `satisfies` table guarantees a newly added RPC
 * method must be explicitly classified before the codebase compiles; unknown types or throwing rules
 * fail closed (`"refuse"`).
 */
import type { RpcMethodType } from "./method-classes.ts";

/**
 * - `admit`: allowed past the handover limit regardless of session activity.
 * - `refuse`: refused with `host_draining { reason: "handover_limit" }`.
 * - `running_session`: allowed only when the target session is proven to be running work (`"running"`),
 *   and refused when the session is idle, missing, or its activity is unreadable.
 */
export type HandoverLimitDecision = "admit" | "refuse" | "running_session";

export type HandoverLimitRule = HandoverLimitDecision | ((record: object) => HandoverLimitDecision);

export type HandoverLimitRuleTable = { readonly [K in RpcMethodType]: HandoverLimitRule };

/** Commands that invoke an LLM summary only when `summarize: true` is requested. */
function refuseWhenSummarizing(record: object): HandoverLimitDecision {
	return Reflect.get(record, "summarize") === true ? "refuse" : "admit";
}

export const HANDOVER_LIMIT_RULE = {
	// observe — reads always pass
	get_protocol_info: "admit",
	get_subscription_limits: "admit",
	list_sessions: "admit",
	list_hands: "admit",
	get_state: "admit",
	get_snapshot: "admit",
	get_entries: "admit",
	read_extension_state: "admit",
	get_messages: "admit",
	get_tree: "admit",
	get_fork_messages: "admit",
	get_last_assistant_text: "admit",
	get_session_stats: "admit",
	get_effect_status: "admit",
	get_pending_inputs: "admit",
	get_follow_up_messages: "admit",
	get_steering_messages: "admit",
	get_commands: "admit",
	get_loaded_surfaces: "admit",
	get_project_trust: "admit",
	get_available_models: "admit",
	get_available_thinking_levels: "admit",
	get_model_thinking_level: "admit",
	get_fast_mode: "admit",
	get_media: "admit",
	memory_report: "admit",
	"eval_cells.list": "admit",
	"eval_cells.peek": "admit",
	list_background: "admit",

	// drive — input into a running turn passes (R1); idle/unreadable sessions are refused
	prompt: "running_session",
	steer: "running_session",
	follow_up: "running_session",
	wake: "running_session",
	admit_external_message: "running_session",
	send_custom_message: "running_session",

	// drive — cancellation, queue maintenance and metadata always pass
	abort: "admit",
	interrupt: "admit",
	abort_retry: "admit",
	abort_compaction: "admit",
	abort_branch_summary: "admit",
	clear_queue: "admit",
	dequeue_message: "admit",
	edit_queued_message: "admit",
	hold_input: "admit",
	withdraw_held_input: "admit",
	append_user_message: "admit",
	append_session_entry: "admit",
	set_label: "admit",
	set_session_name: "admit",
	set_session_archived: "admit",
	set_session_settled: "admit",
	set_thinking_level: "admit",
	set_model: "admit",
	set_auto_compaction: "admit",
	set_permission_preset: "admit",
	set_retry_fallback: "admit",
	pause_for_run: "admit",
	release_tool_barrier: "admit",
	request_self_settle: "admit",
	"eval_cells.stop": "admit",

	// drive — commands that start new turns or host-side execution are refused (R2)
	compact: "refuse",
	continue_from_leaf: "refuse",
	resume_for_run: "refuse",

	// drive — tree navigation and message edits only invoke the model when summarizing (R2)
	navigate_tree: refuseWhenSummarizing,
	edit_user_message: refuseWhenSummarizing,
	edit_assistant_message: refuseWhenSummarizing,

	// answer — interactive UI responses for a running turn always pass
	extension_ui_response: "admit",
	extension_ui_progress: "admit",

	// thread — lifecycle & routing on the predecessor; resume_session starts a turn and is refused (R2)
	new_session: "admit",
	open_session: "admit",
	claim_session: "admit",
	park_session: "admit",
	resume_session: "refuse",
	fork: "admit",
	clone: "admit",
	close_session: "admit",
	retire_session: "admit",
	unload_session: "admit",
	set_session_context: "admit",
	set_telemetry_consent: "admit",
	attach_session: "admit",

	// device_admin — execution/replacement/reload refused (R2); abort/cleanup/settings/reads pass
	select_hand: "admit",
	bash: "refuse",
	abort_bash: "admit",
	record_bash_result: "admit",
	cleanup_bash_output: "admit",
	extension_request: "refuse",
	reload: "refuse",
	check_reload_veto: "admit",
	resolve_path: "admit",
	find_session: "admit",
	login_start: "admit",
	login_cancel: "admit",
	login_api_key: "admit",
	logout: "admit",
	verify_api_key: "admit",
	get_auth_providers: "admit",
	get_provider_accounts: "admit",
	account_order: "admit",
	account_pin: "admit",
	account_remove: "admit",
	account_reset: "admit",
	test_provider_account: "admit",
	set_favorite_models: "admit",
	set_scoped_models: "admit",
	cycle_model: "admit",
	cycle_thinking_level: "admit",
	set_fast_mode: "admit",
	set_steering_mode: "admit",
	set_follow_up_mode: "admit",
	set_auto_retry: "admit",
	set_project_trust: "admit",
	get_project_settings: "admit",
	set_project_setting: "admit",
	read_project_file: "admit",
	write_project_file: "admit",
	get_project_mcp_servers: "admit",
	set_project_mcp_servers: "admit",
	read_project_skill_file: "admit",
	write_project_skill_file: "admit",
	read_user_skill_file: "admit",
	write_user_skill_file: "admit",
	switch_session: "refuse",
	import_jsonl: "refuse",
	export_html: "admit",
	export_jsonl: "admit",

	// connection_local
	drain_if_idle: "admit",
	set_client_info: "admit",
	subscribe_sessions: "admit",
	unsubscribe_sessions: "admit",
	record_user_activity: "admit",
	detach_connection: "admit",
	release_session: "admit",
	warm: "admit",
	host_response: "admit",
	release_attachment: "admit",
	reclaim_session: "admit",
	move_session: "admit",
	get_recovery_page: "admit",
	release_recovery: "admit",
	cancel_attempt: "admit",
	reset_stream: "admit",
} as const satisfies HandoverLimitRuleTable;

/**
 * Classifies an inbound RPC command against the handover-limit table.
 * Fails closed (`"refuse"`) for any non-object, unknown or inherited `type`, or throwing rule.
 */
export function classifyHandoverLimit(record: unknown): HandoverLimitDecision {
	if (typeof record !== "object" || record === null || Array.isArray(record)) return "refuse";
	try {
		const type: unknown = Reflect.get(record, "type");
		if (typeof type !== "string" || !Object.hasOwn(HANDOVER_LIMIT_RULE, type)) return "refuse";
		const entry: HandoverLimitRule = HANDOVER_LIMIT_RULE[type as RpcMethodType];
		return typeof entry === "string" ? entry : entry(record);
	} catch {
		return "refuse";
	}
}
