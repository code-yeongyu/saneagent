import { describe, expect, it } from "vitest";
import { RpcClient } from "../../src/modes/rpc/rpc-client.ts";
import { attachmentRig } from "./rpc-attachment-support.ts";
import { attachmentWireResponse } from "./rpc-attachment-wire-schema.ts";
import { startWorkerHost } from "./rpc-worker-host-support.ts";

// senpi#3814 review H1: every hold the caller owns is its own, however many it opened.
// unload_session is in-process only; a worker isolate answers it as unsupported.
describe("unload counts only other connections", () => {
	const sessionRuntime = "in-process";
	it("unloads a session whose only attachments are the caller's two holds", async () => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const caller = await host.connect();
			const opened = await caller.request({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true });
			const sessionId = opened.data?.sessionId;
			const sessionPath = opened.data?.state?.sessionFile;
			expect(
				await caller.request({ type: "open_session", cwd: host.cwd, sessionPath, attended: false }),
			).toMatchObject({ success: true, data: { sessionId, attached: true } });
			expect((await caller.request({ type: "list_sessions" })).data?.sessions).toEqual([
				expect.objectContaining({ sessionId, attachments: 2 }),
			]);
			const unloaded = await caller.request({ type: "unload_session", sessionId });
			expect(unloaded, JSON.stringify(unloaded)).toMatchObject({ success: true, data: { outcome: "unloaded" } });
		} finally {
			await host.dispose();
		}
	}, 60_000);

	it("counts a client's own second connection as its own, not as another client (senpi#6443)", async () => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const main = await host.connect();
			const second = await host.connect();
			for (const connection of [main, second])
				expect(
					await connection.request({ type: "set_client_info", width: 80, client_id: "one-client" }),
				).toMatchObject({ success: true });
			const opened = await main.request({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true });
			const sessionId = opened.data?.sessionId;
			const sessionPath = opened.data?.state?.sessionFile;
			expect(await second.request({ type: "open_session", cwd: host.cwd, sessionPath })).toMatchObject({
				success: true,
				data: { sessionId, attached: true },
			});

			const dry = await main.request({ type: "unload_session", sessionId, dryRun: true });
			const unloaded = await main.request({ type: "unload_session", sessionId });

			expect(dry, JSON.stringify(dry)).toMatchObject({ data: { dry_run: true, outcome: "ready", blockers: [] } });
			expect(unloaded, JSON.stringify(unloaded)).toMatchObject({ data: { outcome: "unloaded" } });
		} finally {
			await host.dispose();
		}
	});

	// senpi#6443: the name counts on either form of the declaration. A client bound to a session sends its declaration
	// with that session's id, and with the compact flag off that form goes on to the session, past the router.
	it("counts a client that named itself on a session-scoped declaration as one client (senpi#6443)", async () => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const main = await host.connect();
			const second = await host.connect();
			const opened = await main.request({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true });
			const sessionId = opened.data?.sessionId;
			await second.request({ type: "open_session", cwd: host.cwd, sessionPath: opened.data?.state?.sessionFile });
			for (const connection of [main, second])
				expect(
					await connection.request({ type: "set_client_info", sessionId, width: 80, client_id: "one-client" }),
				).toMatchObject({ success: true });

			const dry = await main.request({ type: "unload_session", sessionId, dryRun: true });

			expect(dry, JSON.stringify(dry)).toMatchObject({ data: { dry_run: true, outcome: "ready", blockers: [] } });
		} finally {
			await host.dispose();
		}
	});

	it("counts a client that named itself through RpcClient on a bound connection as one client (senpi#6443)", async () => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		const client = new RpcClient({ socketPath: host.socketPath, keyRoot: host.agentDir });
		try {
			await client.start();
			const opened = await client.openSession({ cwd: host.cwd, retain_on_disconnect: true });
			await client.setClientInfo(80, undefined, "one-client");
			const second = await host.connect();
			await second.request({ type: "set_client_info", width: 80, client_id: "one-client" });
			await second.request({ type: "open_session", cwd: host.cwd, sessionPath: opened.state.sessionFile });

			const dry = await second.request({ type: "unload_session", sessionId: opened.sessionId, dryRun: true });

			expect(dry, JSON.stringify(dry)).toMatchObject({ data: { dry_run: true, outcome: "ready", blockers: [] } });
		} finally {
			await client.stop();
			await host.dispose();
		}
	});

	it("keeps a client's name when a later declaration carries none (senpi#6443)", async () => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const main = await host.connect();
			const second = await host.connect();
			for (const connection of [main, second])
				await connection.request({ type: "set_client_info", width: 80, client_id: "one-client" });
			const opened = await main.request({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true });
			const sessionId = opened.data?.sessionId;
			await second.request({ type: "open_session", cwd: host.cwd, sessionPath: opened.data?.state?.sessionFile });
			// A resize: the declaration is sent again with a new width and no name.
			expect(await second.request({ type: "set_client_info", width: 120 })).toMatchObject({ success: true });
			expect(await second.request({ type: "set_client_info", sessionId, width: 132 })).toMatchObject({
				success: true,
			});

			const dry = await main.request({ type: "unload_session", sessionId, dryRun: true });

			expect(dry, JSON.stringify(dry)).toMatchObject({ data: { dry_run: true, outcome: "ready", blockers: [] } });
		} finally {
			await host.dispose();
		}
	});

	it("counts a connection that named another client, and one that named none, as another client (senpi#6443)", async () => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const main = await host.connect();
			const stranger = await host.connect();
			const unnamed = await host.connect();
			await main.request({ type: "set_client_info", width: 80, client_id: "one-client" });
			await stranger.request({ type: "set_client_info", width: 80, client_id: "another-client" });
			const opened = await main.request({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true });
			const sessionId = opened.data?.sessionId;
			const sessionPath = opened.data?.state?.sessionFile;
			await stranger.request({ type: "open_session", cwd: host.cwd, sessionPath });

			const named = await main.request({ type: "unload_session", sessionId, dryRun: true });
			await unnamed.request({ type: "open_session", cwd: host.cwd, sessionPath });
			const both = await main.request({ type: "unload_session", sessionId, dryRun: true });

			expect(named, JSON.stringify(named)).toMatchObject({
				data: { dry_run: true, outcome: "refused", reason: "attached", detail: "1 other client(s) attached" },
			});
			expect(both, JSON.stringify(both)).toMatchObject({ data: { detail: "2 other client(s) attached" } });
		} finally {
			await host.dispose();
		}
	});

	it("still refuses unload while another connection holds the session", async () => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const caller = await host.connect();
			const other = await host.connect();
			const opened = await caller.request({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true });
			const sessionId = opened.data?.sessionId;
			const sessionPath = opened.data?.state?.sessionFile;
			await caller.request({ type: "open_session", cwd: host.cwd, sessionPath });
			expect(await other.request({ type: "open_session", cwd: host.cwd, sessionPath })).toMatchObject({
				success: true,
			});
			const refused = await caller.request({ type: "unload_session", sessionId });
			expect(refused, JSON.stringify(refused)).toMatchObject({
				data: { outcome: "refused", reason: "attached", detail: "1 other client(s) attached" },
			});
		} finally {
			await host.dispose();
		}
	}, 60_000);
});

// wire contract v1.1: the attachment commands' own session_not_attached carries errorData { reason } only.
it("names why an attachment command found no attachment", async () => {
	await using rig = await attachmentRig();
	const ref = await rig.session();
	const responses = [
		await rig.router.handle({ id: "attach-unowned", type: "attach_session", ...ref }),
		await rig.router.handle({ id: "reclaim-unowned", type: "reclaim_session", ...ref }),
		await rig.send("stranger", { id: "release-unheld", type: "release_attachment", sessionId: ref.sessionId }),
	];
	expect(responses).toMatchObject([
		{ success: false, errorCode: "session_not_attached", errorData: { reason: "no_connection" } },
		{ success: false, errorCode: "session_not_attached", errorData: { reason: "no_connection" } },
		{ success: false, errorCode: "session_not_attached", errorData: { reason: "not_attached" } },
	]);
	for (const response of responses) expect(attachmentWireResponse.safeParse(response).success).toBe(true);
});

// senpi#3814 review L3: open_session is exempt from the gate, but a sessionId on it routes nothing.
it("never lets an open_session carrying a foreign sessionId reach that session", async () => {
	await using rig = await attachmentRig();
	const ref = await rig.session();
	// open_session declares no sessionId; a client can still put one on the wire.
	const foreign = { sessionId: ref.sessionId };
	const opened = await rig.send("stranger", { id: "open-foreign", type: "open_session", cwd: rig.dir, ...foreign });
	expect(opened).toMatchObject({ success: true });
	expect((opened?.data as { sessionId?: string } | undefined)?.sessionId).not.toBe(ref.sessionId);
	expect(rig.registry.peek(ref.sessionId)?.attachments).toBe(1);
	expect(
		await rig.send("stranger", { id: "mutate", type: "append_user_message", sessionId: ref.sessionId, content: "x" }),
	).toMatchObject({ success: false, errorCode: "session_not_attached" });
});
