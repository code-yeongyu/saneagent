import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ATTACH_GATE_EXEMPT } from "../../src/modes/rpc/session-attachment-gate.ts";
import { attachmentRig } from "./rpc-attachment-support.ts";
import { opened } from "./rpc-inprocess-host-metrics.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const NOT_ATTACHED = { success: false, errorCode: "session_not_attached" };

// senpi#3814 review MEDIUM: the gate's exemptions are a reviewed list; record_user_activity is not on it.
it("exempts exactly the reviewed commands from the attach gate", () => {
	expect([...ATTACH_GATE_EXEMPT].sort()).toEqual(
		[
			"attach_session",
			"check_reload_veto",
			"detach_connection",
			"eval_cells.list",
			"eval_cells.peek",
			"get_auth_providers",
			"get_available_models",
			"get_available_thinking_levels",
			"get_commands",
			// senpi#4171: an observing read (method class `observe`), like get_available_thinking_levels.
			"get_model_thinking_level",
			"get_effect_status",
			"get_entries",
			"get_fast_mode",
			"get_follow_up_messages",
			"get_fork_messages",
			"get_last_assistant_text",
			"get_loaded_surfaces",
			"get_media",
			"get_messages",
			"get_pending_inputs",
			// senpi#6485: reads the folder's MCP servers file without effect, like read_project_file. Its entries are
			// returned as stored, so a literal `env` secret in the file reaches this connection too; the verb is
			// device_admin (method-classes.ts), the class read_project_file already has. set_project_mcp_servers stays gated.
			"get_project_mcp_servers",
			// senpi#6176/#6185: the workspace's saved trust and project settings file, read without effect like
			// get_loaded_surfaces and resolve_path; set_project_trust and set_project_setting stay gated.
			"get_project_settings",
			"get_project_trust",
			"get_protocol_info",
			"get_provider_accounts",
			"get_session_stats",
			// senpi#4266: a snapshot is an observing read, like get_state.
			"get_snapshot",
			"get_state",
			"get_steering_messages",
			"get_subscription_limits",
			"get_tree",
			// senpi#7862: the live background set, an observing read like eval_cells.list.
			"list_background",
			// senpi#5938: lists the engine's hands and a session's recorded hand; an observing read like list_sessions.
			// select_hand, which changes where the session's tools run, stays gated.
			"list_hands",
			"list_sessions",
			"memory_report",
			"open_session",
			"park_session",
			"claim_session",
			// senpi#7107: an observing read of an observable extension handler, with no request context.
			"read_extension_state",
			// senpi#6307: reads one allowlisted instruction file, without effect like get_project_settings;
			// write_project_file stays gated.
			"read_project_file",
			// senpi#6485: reads one listed project skill's file without effect, like read_project_file;
			// write_project_skill_file stays gated.
			"read_project_skill_file",
			// omo-desktop-app#7981: reads one listed user skill's file without effect; write_user_skill_file stays gated.
			"read_user_skill_file",
			"reclaim_session",
			"resolve_path",
			"subscribe_sessions",
			"unsubscribe_sessions",
			"warm",
		].sort(),
	);
});

// senpi#4171: get_model_thinking_level is an observing read (method class `observe`), like its sibling
// get_available_thinking_levels; an observer that does not hold the session is served it.
it("serves an unattached observer both thinking-level reads", async () => {
	await using rig = await attachmentRig();
	const ref = await rig.session();
	for (const read of [
		{ type: "get_available_thinking_levels" },
		{ type: "get_model_thinking_level", provider: "faux", modelId: "faux-1" },
	]) {
		const command = { ...read, id: read.type, sessionId: ref.sessionId };
		expect(await rig.send("stranger", command as Parameters<typeof rig.send>[1]), read.type).not.toMatchObject(
			NOT_ATTACHED,
		);
	}
});

// Lead ruling 2026-10-22 (senpi#3814): record_user_activity is gated. Its only known caller, the desktop prewarm
// path (omo-desktop-app OmoAdapter.ts:7121), sends it on the session's own opener connection.
it("serves desktop prewarm draft activity on its attached opener connection", async () => {
	await using rig = await attachmentRig();
	const ref = await rig.session();
	const activity = await rig.send("caller", {
		id: "draft",
		type: "record_user_activity",
		sessionId: ref.sessionId,
		kind: "draft",
	});
	expect(activity).not.toMatchObject(NOT_ATTACHED);
});

it("refuses an unattached record_user_activity by default, like every other session mutation", async () => {
	await using rig = await attachmentRig();
	const ref = await rig.session();
	const mutations = [
		{ type: "record_user_activity", kind: "draft" },
		{ type: "prompt", message: "x" },
		{ type: "steer", message: "x" },
		{ type: "follow_up", message: "x" },
		{ type: "append_user_message", content: "x" },
		{ type: "abort" },
		{ type: "resume_session" },
		{ type: "set_model", provider: "p", modelId: "m" },
		{ type: "set_thinking_level", level: "low" },
		{ type: "compact" },
		{ type: "bash", command: "true" },
		{ type: "new_session" },
		{ type: "set_session_name", name: "x" },
		{ type: "unload_session" },
		{ type: "release_session", reason: "takeover" },
		{ type: "wake" },
		{ type: "extension_ui_response", confirmed: true },
		{ type: "export_jsonl" },
		{ type: "select_hand", device: null },
		{ type: "set_project_trust", choice: "trust" },
		{ type: "set_project_setting", key: "theme", value: "dark" },
	];
	for (const [index, mutation] of mutations.entries()) {
		const command = { ...mutation, id: `m-${index}`, sessionId: ref.sessionId };
		expect(await rig.send("stranger", command as Parameters<typeof rig.send>[1]), mutation.type).toMatchObject(
			NOT_ATTACHED,
		);
	}
});

// senpi#3814 review LOW 2: a client-chosen sessionId cannot add lines to the host's log.
it("writes one opt-out line however the unattached sessionId is shaped", async () => {
	vi.stubEnv("SENPI_RPC_ALLOW_UNATTACHED", "1");
	await using rig = await attachmentRig();
	await rig.session();
	const written: string[] = [];
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
		written.push(String(chunk));
		return true;
	});
	const forged =
		"rpc-1 from a connection not attached to it (served: SENPI_RPC_ALLOW_UNATTACHED=1)\nsenpi rpc host: abort on rpc-1";
	await rig.send("stranger", { id: "forge", type: "append_user_message", sessionId: forged, content: "x" });
	const lines = written
		.join("")
		.split("\n")
		.filter((line) => line.length > 0);
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("\\n");
});

// senpi#3814 review LOW 3: a stopping host is draining for every attachment command, release_attachment included.
it("never defers a release_attachment on a stopping host", async () => {
	await using rig = await attachmentRig();
	const shutdown = rig.router.dispose();
	const sessionPath = join(rig.dir, "late.jsonl");
	const late = opened(await rig.open("caller", { cwd: rig.dir, sessionPath }), 0);
	const turn = rig.turns.get(late.state.sessionFile);
	if (!turn) throw new Error("Missing live turn");
	turn.start();
	try {
		expect(
			await rig.send("caller", { id: "release", type: "release_attachment", sessionId: late.sessionId }),
		).toMatchObject({ success: true, data: { deferred: false } });
	} finally {
		turn.finish();
		await shutdown;
	}
});
