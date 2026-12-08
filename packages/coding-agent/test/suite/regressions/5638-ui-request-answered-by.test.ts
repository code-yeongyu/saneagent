// senpi#5638: `ui_request_settled` names the client that answered a dialog, as `answeredBy` (the answering connection's
// declared `remoteOrigin`), so a local UI can show "Answered on <device>". It is set only when an answer settled the
// dialog: a cancel, or an answer from a connection that declared no origin, carries none. Protocol contract consumed
// by the desktop and TUI dialog observers.
import { expect, it } from "vitest";
import { dataOf, type RawClient, statusHost, type WireRecord } from "../rpc-session-status-support.ts";

const ORIGIN = { deviceId: "device-a", deviceName: "Laptop" };

async function prepared() {
	const rig = await statusHost();
	const owner = rig.client("owner");
	const remote = rig.client("remote");
	const observer = rig.client("observer");
	const opened = dataOf(await owner.request({ type: "open_session", cwd: rig.cwd, retain_on_disconnect: true }));
	const sessionId = String(opened.sessionId);
	const durableSessionId = String((opened.state as { sessionId?: unknown } | undefined)?.sessionId);
	const shared = await remote.request({ type: "attach_session", sessionId, durableSessionId });
	if (shared.success !== true) throw new Error(`attach_session refused: ${JSON.stringify(shared)}`);
	const cancel = new AbortController();
	const api = [...rig.extensionApis.values()][0];
	if (!api) throw new Error("missing extension API");
	api.registerCommand("raise", {
		description: "fixture: raise one confirm during this command's dispatch",
		handler: async (_args, ctx) => {
			void ctx.ui.confirm("Confirm", "Proceed?", { signal: cancel.signal });
		},
	});
	await observer.request({ type: "subscribe_sessions", mirror: "all", dialogs: true, observe: true });
	expect(await remote.request({ type: "set_client_info", width: 80, remoteOrigin: ORIGIN })).toMatchObject({
		success: true,
	});
	return { rig, owner, remote, observer, sessionId, cancel };
}

const raised = (client: RawClient): Promise<WireRecord> =>
	client.waitFor((r) => r.type === "extension_ui_request" && r.method === "confirm");
const settled = (observer: RawClient, uiRequestId: unknown): Promise<WireRecord> =>
	observer.waitFor((r) => r.type === "ui_request_settled" && r.uiRequestId === uiRequestId);

it("names the answering remote device on the settle", async () => {
	const { rig, owner, remote, observer, sessionId } = await prepared();
	await using _rig = rig;
	await owner.request({ type: "prompt", sessionId, message: "/raise" });
	const frame = await raised(owner);
	const done = settled(observer, frame.id);
	await remote.request({
		type: "extension_ui_response",
		sessionId,
		id: "answer-1",
		uiRequestId: frame.id,
		confirmed: true,
	});
	expect(await done).toMatchObject({ disposition: "answered", answeredBy: ORIGIN });
});

it("carries no answeredBy for an answer from a connection that declared no origin, nor for a cancel", async () => {
	const { rig, owner, observer, sessionId, cancel } = await prepared();
	await using _rig = rig;
	await owner.request({ type: "prompt", sessionId, message: "/raise" });
	const local = await raised(owner);
	const localDone = settled(observer, local.id);
	await owner.request({
		type: "extension_ui_response",
		sessionId,
		id: "answer-2",
		uiRequestId: local.id,
		confirmed: true,
	});
	expect(await localDone).not.toHaveProperty("answeredBy");

	await owner.request({ type: "prompt", sessionId, message: "/raise" });
	const next = await owner.waitFor(
		(r) => r.type === "extension_ui_request" && r.method === "confirm" && r.id !== local.id,
	);
	const cancelled = settled(observer, next.id);
	cancel.abort();
	const record = await cancelled;
	expect(record.disposition).toBe("cancelled");
	expect(record).not.toHaveProperty("answeredBy");
});
