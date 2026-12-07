// senpi#5703: every dialog frame names the connection whose command raised it as `raisedBy`, not only `question`
// frames, so a host that delegates connections can answer "may this connection answer this dialog?" exactly: the
// raising connection sees its own `connectionId`, and an observer receiving the mirror sees an id that is not its own.
import { expect, it } from "vitest";
import { dataOf, type RawClient, statusHost, type WireRecord } from "../rpc-session-status-support.ts";

const METHODS = ["select", "confirm", "input", "editor"] as const;

async function connectionIdOf(client: RawClient): Promise<string> {
	const id = dataOf(await client.request({ type: "get_protocol_info" })).connectionId;
	if (typeof id !== "string") throw new Error("get_protocol_info answered no connectionId");
	return id;
}

it("names the raising connection on every dialog kind, on the frame and on the mirror", async () => {
	const rig = await statusHost();
	await using _rig = rig;
	const owner = rig.client("owner");
	const raiser = rig.client("raiser");
	const observer = rig.client("observer");
	const opened = dataOf(await owner.request({ type: "open_session", cwd: rig.cwd, retain_on_disconnect: true }));
	const sessionId = String(opened.sessionId);
	const durableSessionId = String((opened.state as { sessionId?: unknown } | undefined)?.sessionId);
	expect((await raiser.request({ type: "attach_session", sessionId, durableSessionId })).success).toBe(true);
	const cancel = new AbortController();
	const dialogs: Promise<unknown>[] = [];
	const api = [...rig.extensionApis.values()][0];
	if (!api) throw new Error("missing extension API");
	api.registerCommand("raise", {
		description: "fixture: raise one dialog of each kind during this command's dispatch",
		handler: async (_args, ctx) => {
			dialogs.push(
				ctx.ui.select("Pick", ["a"], { signal: cancel.signal }),
				ctx.ui.confirm("Confirm", "Proceed?", { signal: cancel.signal }),
				ctx.ui.input("Name", "placeholder", { signal: cancel.signal }),
				ctx.ui.editor("Edit", "text", { signal: cancel.signal }),
			);
		},
	});
	await observer.request({ type: "subscribe_sessions", mirror: "all", dialogs: true, observe: true });
	const raiserId = await connectionIdOf(raiser);
	const observerId = await connectionIdOf(observer);
	const from = observer.inbox.length;

	await raiser.request({ type: "prompt", sessionId, message: "/raise" });

	for (const method of METHODS) {
		const frame = await raiser.waitFor((r) => r.type === "extension_ui_request" && r.method === method);
		const mirror = await observer.waitFor(
			(r) => r.type === "ui_request_pending" && r.method === method && observer.inbox.indexOf(r) >= from,
		);
		expect(frame.raisedBy).toBe(raiserId);
		expect((mirror.request as WireRecord).raisedBy).toBe(raiserId);
		expect((mirror.request as WireRecord).raisedBy).not.toBe(observerId);
	}
	cancel.abort();
	// The RPC editor dialog does not follow its signal, so the rig's session close rejects it; observe every dialog's
	// settlement so that rejection is not reported as unhandled.
	void Promise.allSettled(dialogs);
});
