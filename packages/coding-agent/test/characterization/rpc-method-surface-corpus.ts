/**
 * The X14 corpus (plan row P0-03g): one request per RPC method the local multi-session host accepts today, and
 * today's answer to it. `rpc-method-surface.test.ts` replays it over a real socket; the inbound validator test
 * (`test/rpc/method-class-schema.test.ts`) replays the same records through `validateRpcInboundRecord`, so a
 * record a local client sends today is never refused by it (senpi#4324, risk K8).
 */
import type { RpcCommand } from "../../src/modes/rpc/rpc-types.ts";

type WireRecord = Record<string, unknown>;
export type Opened = { sessionId: string; state: { sessionFile: string } };

export const NO_ID = "00000000-0000-7000-8000-000000000000";
/** Host commands carry no `sessionId` routing envelope; every other method is routed to the fresh session. */
const HOST_METHODS = new Set(
	"get_protocol_info open_session park_session claim_session close_session release_session unload_session detach_connection get_subscription_limits list_sessions find_session retire_session subscribe_sessions unsubscribe_sessions set_session_context set_telemetry_consent warm attach_session release_attachment reclaim_session move_session list_hands select_hand".split(
		" ",
	),
);

/**
 * Today's handler table, `[request payload JSON =>] answer`. Each method runs against a fresh session
 * (`$SID`, `$PATH`, `$NO`, `$TMP` are filled in). The answer is `ok` plus the sorted top-level `data`
 * keys, or `no:<errorCode>:<error>`. A method added to or removed from `RpcCommand` fails tsc here.
 */
export const TODAY: { readonly [M in RpcCommand["type"]]: string } = {
	get_recovery_page: "no:feature_disabled:feature_disabled",
	release_recovery: "no:feature_disabled:feature_disabled",
	cancel_attempt: "no:feature_disabled:feature_disabled",
	reset_stream: "no:feature_disabled:feature_disabled",
	get_protocol_info:
		"ok{agentDir,capabilities,connectionId,engineOrdinal,engineVersion,generation,instanceId,launch_profile,memory_pressure,method_classes,mode,path_identity_resolver,protocolVersion,serverVersion}",
	open_session: "ok{durableSessionId,permissionPreset,permissionPresetSource,permissionPresetStatus,sessionId,state}",
	close_session: '{"sessionId":"$SID"} => ok{}',
	release_session:
		'{"sessionId":"$SID","reason":"takeover"} => ok{attachments,dropped,released,session_id,session_path}',
	unload_session: '{"sessionId":"$SID"} => ok{outcome,sessionPath}',
	detach_connection: "ok{deferred,deferredReasons}",
	get_subscription_limits: "ok{accounts}",
	list_sessions: "ok{sessions}",
	subscribe_sessions: "ok{hostGeneration,hostInstanceId,seq,snapshot,subscriptionId}",
	unsubscribe_sessions:
		'{"subscriptionId":"$NO"} => no:unknown_subscription:unknown_subscription: this connection holds no subscription with that id',
	set_session_context: '{"sessionId":"$SID","patch":{"lane":"x14"}} => ok{context}',
	set_telemetry_consent: '{"sessionId":"$SID","consent":"declined"} => ok',
	warm: "ok{state}",
	park_session: '{"cwd":"$TMP","context":{"role":"speculative"}} => ok{state}',
	claim_session: '{"cwd":"$TMP","context":{"role":"missing"}} => ok{claimed}',
	attach_session:
		'{"sessionId":"$SID","durableSessionId":"$NO"} => no:session_identity_mismatch:session_identity_mismatch',
	release_attachment: '{"sessionId":"$SID"} => ok{deferred}',
	list_hands: "no::hand_selection_unsupported",
	select_hand: '{"sessionId":"$SID","device":null} => no::hand_selection_unsupported',
	reclaim_session:
		'{"sessionPath":"$PATH","durableSessionId":"$NO","expectedHostInstance":"$NO"} => no:session_identity_mismatch:session_identity_mismatch',
	move_session: '{"op":"status","moveId":"$NO"} => ok{reason,state}',
	find_session: '{"durableSessionId":"$NO"} => ok{unknown}',
	retire_session: '{"durableSessionId":"$NO"} => no:session_not_found:session_not_found',
	prompt: '{"message":"Hello."} => ok{disposition,turnId}',
	release_tool_barrier: '{"barrierId":"$NO"} => ok{released}',
	send_custom_message: '{"customType":"x14","content":"note","display":false} => ok',
	continue_from_leaf: "no:nothing_to_continue:There is nothing to continue: the session has no messages yet.",
	resume_session: "ok{deliveredHeldInputs,deliveredNotices,pauseSeq,reason,resumed,turnStarted}",
	append_user_message: '{"content":"Appended."} => ok',
	append_session_entry: '{"entry":{"type":"label","id":"x14","parentId":null,"timestamp":"","targetId":"$NO"}} => ok',
	steer: '{"message":"Steer."} => ok{disposition}',
	follow_up: '{"message":"Follow up."} => ok{disposition}',
	abort: "ok",
	interrupt: "ok{interrupted}",
	hold_input: '{"inputId":"$NO","revision":1,"text":"Held."} => no::hold_input_requires_interactive_client',
	withdraw_held_input: '{"inputId":"$NO"} => no::hold_input_requires_interactive_client',
	pause_for_run:
		'{"parentSessionId":"$NO","parentPauseSeq":1,"runRef":{"kind":"task","id":"$NO"}} => no::task_parent_required: only the connection that owns this task child may pause or resume it for a run',
	resume_for_run:
		'{"parentSessionId":"$NO","parentPauseSeq":1,"resumeId":"$NO","childSeqCutoff":0} => no::task_parent_required: only the connection that owns this task child may pause or resume it for a run',
	abort_compaction: "ok",
	reload: "ok{cancelled}",
	check_reload_veto: "ok{cancelled}",
	clear_queue: "ok{followUp,ordered,steering}",
	dequeue_message: '{"queuedId":"$NO"} => ok{action,queuedId,reason,status}',
	edit_queued_message: '{"queuedId":"$NO","text":"Edited."} => ok{action,queuedId,reason,status}',
	get_steering_messages: "ok{messages,ordered}",
	get_follow_up_messages: "ok{messages,ordered}",
	abort_branch_summary: "ok",
	new_session: "ok{cancelled}",
	wake: "ok{admitted}",
	admit_external_message:
		'{"deliveryId":"$NO","text":"X14 delivery.","deliverAs":"followUp","whenIdle":"queue"} => ok{kind,queuePosition,turnId}',
	get_state:
		"ok{activity,answeredUiRequests,autoCompactionEnabled,contextUsage,cwd,effectivePermissionPreset,effectiveProjectTrust,entries,fastMode,favoriteModels,followUp,followUpMode,holds,isBashRunning,isCompacting,isStreaming,lifecycle,messageCount,model,ordered,pause,paused,pausedHeldInputCount,pausedNoticeCount,pendingDialogs,pendingMessageCount,pendingModelSwitch,pendingQuestions,permissionPreset,permissionPresetSource,permissionPresetStatus,projectTrusted,retryAttempt,runPaused,scopedModels,sessionFile,sessionId,sessionModelThinkingLevels,steering,steeringMode,streamStartTimeoutMs,thinkingLevel,thinkingLevelSource,usageTotals}",
	get_snapshot: '{"tail":0} => ok{entries,history_truncated,markerId,next_before,state}',
	request_self_settle: "ok{epoch,humanInputRevision,reason,recorded}",
	get_effect_status: '{"effectId":"$NO"} => ok{found,searched}',
	get_pending_inputs: "ok{inputs,lifetimeId,outcomes,throughCursor}",
	set_model:
		'{"provider":"faux","modelId":"faux-1"} => ok{api,baseUrl,contextWindow,cost,id,input,maxTokens,name,provider,reasoning}',
	set_favorite_models: '{"models":[]} => ok',
	set_scoped_models: '{"models":[]} => ok',
	cycle_model: "ok:object",
	get_available_models: "ok{models}",
	set_thinking_level: '{"level":"off"} => ok',
	cycle_thinking_level: "ok:object",
	get_available_thinking_levels: "ok{levels}",
	get_model_thinking_level: '{"provider":"faux","modelId":"faux-1"} => ok{availableLevels,level,source}',
	set_fast_mode: '{"enabled":false} => no::Fast mode is only available for ChatGPT Subscription models.',
	get_fast_mode: "ok{enabled,serviceTier}",
	set_steering_mode: '{"mode":"all"} => ok',
	set_follow_up_mode: '{"mode":"all"} => ok',
	compact: "no::Nothing to compact (session too small)",
	set_auto_compaction: '{"enabled":false} => ok',
	set_permission_preset:
		'{"permissionPreset":"ask"} => ok{permissionPreset,permissionPresetSource,permissionPresetStatus}',
	set_auto_retry: '{"enabled":false} => ok',
	abort_retry: "ok",
	set_retry_fallback:
		'{"retryFallback":{}} => no::set_retry_fallback is for a single-session rpc process; a host session takes open_session.retryFallback.',
	bash: '{"command":"true"} => ok{cancelled,exitCode,output,truncated}',
	record_bash_result:
		'{"command":"true","result":{"output":"","exitCode":0,"cancelled":false,"truncated":false}} => ok',
	abort_bash: "ok",
	cleanup_bash_output: '{"path":"$TMP/missing.txt"} => ok',
	set_label: '{"entryId":"$NO","label":"x14"} => no::Entry <uuid> not found',
	navigate_tree: '{"entryId":"$NO"} => no:not_found:Entry <uuid> not found',
	get_session_stats:
		"ok{assistantMessages,contextUsage,cost,failures,sessionFile,sessionId,tokens,toolCalls,toolResults,totalMessages,userMessages}",
	resolve_path: '{"path":"."} => ok{base,kind,realpath,status}',
	memory_report: "no::memory_report_disabled: start the host with SENPI_MEMORY_REPORT=1",
	export_html: '{"outputPath":"$TMP/x14.html"} => no::Nothing to export yet - start a conversation first',
	export_jsonl: '{"outputPath":"$TMP/x14.jsonl"} => ok{path}',
	switch_session: '{"sessionPath":"$TMP/missing.jsonl"} => ok{cancelled}',
	fork: '{"entryId":"$NO"} => no::Invalid entry ID for forking',
	edit_assistant_message: '{"entryId":"$NO","text":"Edited."} => no:not_found:Entry <uuid> not found',
	edit_user_message: '{"entryId":"$NO","text":"Edited."} => no:not_found:Entry <uuid> not found',
	clone: "no::This session has not been saved yet. Send a message before cloning or forking it.",
	get_fork_messages: "ok{messages}",
	get_entries: "ok{entries,leafId}",
	get_tree: "ok{leafId,tree}",
	get_last_assistant_text: "ok{}",
	set_session_name: '{"name":"X14"} => ok',
	set_session_archived: '{"archived":true} => ok',
	set_session_settled: '{"settled":true,"by":{"kind":"user"}} => ok',
	record_user_activity: '{"kind":"draft"} => ok',
	import_jsonl: '{"inputPath":"$TMP/missing.jsonl"} => no::File not found: <tmp>/missing.jsonl',
	get_messages: "ok{messages}",
	get_media: '{"toolCallId":"$NO","contentIndex":0} => no:media_not_found:media_not_found',
	get_commands: "ok{commands}",
	get_loaded_surfaces: "ok{extensions,mcpServers}",
	get_project_trust: "ok{basis,choices,cwd,locked,projectTrusted,requiresTrust,saved,trustGatedPaths}",
	set_project_trust:
		'{"choice":"trust"} => ok{basis,choices,cwd,locked,projectTrusted,requiresTrust,saved,trustGatedPaths}',
	get_project_settings: "ok{cwd,error,exists,path,projectTrusted,settings}",
	set_project_setting:
		'{"key":"1x14","value":true} => no:invalid_argument:set_project_setting requires an identifier \'key\' and a JSON \'value\' (null removes the key).',
	read_project_file: '{"path":"AGENTS.md"} => ok{content,cwd,etag,exists,path,projectTrusted}',
	write_project_file:
		'{"path":"x14.ts","content":"x","ifEtag":null} => no:project_file_not_allowed:x14.ts is not a project file inside this workspace (AGENTS.md, CLAUDE.md, .omo/rules/** or .omo/omo.jsonc).',
	get_project_mcp_servers: "ok{cwd,etag,exists,mcpServers,parseError,path,projectTrusted}",
	set_project_mcp_servers:
		'{"patch":"x14","ifEtag":null} => no:invalid_argument:set_project_mcp_servers requires an object \'patch\' (server name to entry, or null to remove) and \'ifEtag\' (the etag read, or null to create).',
	read_project_skill_file:
		'{"skill":"x14-none"} => no:project_skill_not_listed:No skill named "x14-none" is listed for this session.',
	write_project_skill_file:
		'{"skill":"x14-none","content":"x","ifEtag":null} => no:project_skill_not_listed:No skill named "x14-none" is listed for this session.',
	read_user_skill_file:
		'{"skill":"x14-none"} => no:user_skill_not_listed:No user skill named "x14-none" is listed for this session.',
	write_user_skill_file:
		'{"skill":"x14-none","content":"x","ifEtag":null} => no:user_skill_not_listed:No user skill named "x14-none" is listed for this session.',
	extension_request: '{"name":"x14-none"} => no::Unknown extension RPC request: x14-none',
	read_extension_state:
		'{"name":"x14-none"} => no:unknown_observable_request:No extension answers x14-none as an observable read',
	"eval_cells.list": "ok:object",
	list_background: "ok{items}",
	"eval_cells.peek": '{"cellId":"$NO"} => no:eval_cell_not_found:Unknown detached eval cell "<uuid>"',
	"eval_cells.stop": '{"cellId":"$NO"} => no:eval_cell_not_found:Unknown detached eval cell "<uuid>"',
	get_auth_providers: "ok{providers}",
	login_start: '{"provider":"x14-none"} => ok',
	login_cancel: '{"provider":"x14-none"} => ok',
	login_api_key: '{"provider":"x14-none","key":"x14-not-a-key"} => ok',
	logout: '{"provider":"x14-none"} => ok',
	verify_api_key: '{"provider":"x14-none","key":"x14-not-a-key"} => ok{ok,reason}',
	get_provider_accounts: '{"provider":"x14-none"} => ok{accounts,ordered}',
	account_pin: '{"provider":"x14-none","name":null} => no::No stored credential for provider: x14-none',
	account_remove: '{"provider":"x14-none","name":"x14"} => no:account_not_found:Provider account not found: x14',
	account_reset:
		'{"provider":"x14-none","name":"x14"} => no:account_not_found:Provider account not found. Refresh the account list.',
	account_order: '{"provider":"x14-none","names":null} => no::No stored credential for provider: x14-none',
	test_provider_account: '{"provider":"x14-none","name":"x14"} => no::unsupported_provider',
	set_client_info: '{"width":80} => ok',
};

/** Splits a table row into its request payload (placeholders filled) and today's answer. */
function parseRow(row: string, opened: Opened, tmp: string): { payload: WireRecord; answer: string } {
	const split = row.indexOf(" => ");
	if (split < 0) return { payload: {}, answer: row };
	const fill: Record<string, string> = { SID: opened.sessionId, PATH: opened.state.sessionFile, NO: NO_ID, TMP: tmp };
	const json = row.slice(0, split).replace(/\$(SID|PATH|NO|TMP)/g, (_, name: string) => fill[name] ?? name);
	return { payload: JSON.parse(json) as WireRecord, answer: row.slice(split + 4) };
}

/** The record X14 sends for `method` against the fresh session `opened` (without the request `id`), and today's answer. */
export function corpusRequest(
	method: string,
	row: string,
	opened: Opened,
	tmp: string,
): { record: WireRecord; answer: string } {
	const { payload, answer } = parseRow(row, opened, tmp);
	const routing = HOST_METHODS.has(method) ? {} : { sessionId: opened.sessionId };
	return { record: { type: method, ...routing, ...payload }, answer };
}
