import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { getAgentDir, VERSION } from "../../src/config.ts";
import { engineBuildIdentityFrom } from "../../src/core/engine-build-identity.ts";
import { describeRpcMethodClasses } from "../../src/modes/rpc/method-classes.ts";
import { SessionCommandRouter } from "../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../src/modes/rpc/session-event-writer.ts";

// The exact capability list a multi-session host advertises: the wire contract clients negotiate against.

function routerFor() {
	const registry = { list: () => [] } as never;
	return new SessionCommandRouter(registry, new SessionEventWriter(() => {}), { cwd: "/tmp" });
}

describe("multi-session RPC protocol info", () => {
	test("advertises multi-session capability before any session is opened", async () => {
		expect(await routerFor().handle({ id: "probe", type: "get_protocol_info" })).toEqual({
			id: "probe",
			type: "response",
			command: "get_protocol_info",
			success: true,
			data: {
				protocolVersion: 1,
				serverVersion: VERSION,
				capabilities: [
					"multi_session",
					"snapshot_cursor",
					"ui_answer_ledger",
					"secret_input_v1", // senpi#5108: hosts advertise guarded private input.
					"dialog_observer",
					"session_lifecycle",
					"expected_host_instance",
					"attach_session",
					"session_replaced_origin",
					"release_attachment",
					"release_caller_aware",
					"reclaim_session",
					"auto_title_sessions",
					"media_placeholders",
					"durable_client_message_id",
					"effect_ledger",
					"subscription_limits",
					"resolve_path",
					"find_session", // senpi#6429: which session file carries a durable id, read-only.
					"steer_when_idle",
					"continue_from_leaf",
					"abort_keep_queued",
					"stop_keep_person_queued", // senpi#7983: a person's Stop with keepQueued runs the person's queued input next.
					"eval_cells",
					"background_set", // senpi#7862: list_background, the background_set event, the whole-set background stop.
					"auth_key_verify",
					"provider_account_test",
					"account_reset",
					"queued_message_revision",
					"tool_barrier",
					"user_activity",
					"session_model_scope", // senpi#5933: set_model honours scope "session".
					"session_held",
					"session_row_hold", // senpi#7583: a listed session row carries its engine hold.
					"external_admission_position", // senpi#7590: an admission receipt names its own pending position.
					"delivery_notice", // senpi#7964: admit_external_message takes deliverAs "notice".
					"resume_session",
					"resume_session_guarded_admission_v1",
					"stream_start_timeout_state", // state carries the effective provider stream-start timeout.
					"attended",
					"person_inputs",
					"observe_reads",
					"entries_tail",
					"set_permission_preset_v1",
					"prompt_answerer", // senpi#7572: an opener can ask that only its run's designated answerer resolve its prompts.
					"retain_on_disconnect",
					"open_session_header_cwd", // senpi#6427: an open by path with no cwd works where the file's header says.
					"open_session_fork", // omo#13031: an open with forkFrom forks a session file of this host.
					"detach_connection",
					"delegated_connection_v1",
					"delegation_roles_v1",
					"peer_agent_role_v1",
					"same_account_delegation_v1",
					"machine_op_v1", // senpi#6752: the local relay host's device ops run in the engine.
					"unload_session",
					"unload_refuse_deliveries", // senpi#7004: an unload can refuse to drop a busy session's unwritten deliveries.
					"unload_graceful", // oh-my-openagent#14313: unload_session { graceful, waitMs } drains the turn.
					"unload_session_dry_run",
					"client_identity",
					"move_session",
					"move_session_revoke",
					"move_session_copy",
					"move_session_export_inline", // senpi#6267: a move's bundle travels inside the move answers.
					"move_session_import_files",
					"move_session_import_session_dir",
					"move_session_import_open",
					"move_session_inline_max_bytes:1048576",
					"move_session_identity", // senpi#6435: a session's recorded repository, read without a release.
					"move_session_prepare_repository", // senpi#6435: prepare checks the folder's repository.
					"move_session_prepare_occupied", // senpi#6471: prepare refuses a landing file that is already taken.
					"move_session_status_landed_path", // senpi#6436: where an accepted move landed.
					"move_session_status_writable", // senpi#6473: whether the landed copy can still be written.
					"move_session_status_landing",
					"release_session_expect_id",
					"move_session_ownership",
					"session_relocation",
					"session_context",
					"session_kind",
					"session_status",
					"auto_title_per_session",
					"durable_session_id",
					"moved_path_guard",
					"prompt_surface",
					"prompt_surface_chat",
					"browser_engine",
					"host_tools", // senpi#5045: sessions attach show_html_page through the SDK, so an app may serve it.
					"inline_html", // senpi#6346: show_html_page says the page was shown only to a client that declared this.
					"session_env",
					"retry_fallback_profile",
					"session_persona",
					"session_persona_durable", // senpi#7979: the persona is recorded in the session file.
					"session_grants", // senpi#7944: persona.grants is the session's own policy.
					"session_persistence_none",
					"session_tools_none_enforced",
					"session_retirement",
					"retire_session",
					"telemetry_consent", // senpi#7446: each session's telemetry follows its own callers' answers.
					"permission_preset_accept_edits",
					"permission_preset_auto",
					"tool_runtime:in-process",
					"offload_api",
				],
				mode: "multi",
				// Host identity (`protocol-identity.ts`): the instance is this process, the
				// engine ordinal is built from this tree's VERSION by an independent builder,
				// and the launch profile of a router built here is whatever argv the test
				// runner has - `test/rpc-protocol-identity.test.ts` pins its contents against
				// a host launched with known flags.
				instanceId: expect.stringMatching(/^[0-9a-f-]{36}$/),
				generation: 0,
				engineVersion: VERSION,
				engineOrdinal: engineBuildIdentityFrom({ version: VERSION }).ordinal,
				launch_profile: { profile_id: expect.stringMatching(/^[0-9a-f]{64}$/), core: expect.anything() },
				agentDir: resolve(getAgentDir()),
				memory_pressure: false,
				// The method-class table this engine runs; `test/rpc/method-class-table.test.ts` pins how the digest is built.
				method_classes: describeRpcMethodClasses(),
				path_identity_resolver: {
					state: expect.stringMatching(/^(not_started|ready|unavailable)$/),
					detail: expect.toSatisfy((value: unknown) => value === null || typeof value === "string"),
				},
			},
		});
	});
});
