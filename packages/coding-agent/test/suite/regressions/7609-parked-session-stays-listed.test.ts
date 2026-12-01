/**
 * senpi#7609 with the senpi#6190 contract: a restarted host that leaves an idle retained session parked still lists it,
 * with its durable id and a handle, so a client that finds sessions through `list_sessions` (a session-to-session
 * delivery resolves its target there) still reaches it. A command that brings work (an attach, a prompt) loads it
 * under the listed handle; a read does not load it. A session the host parks later (an unload, the idle sweep) is
 * listed and woken the same way.
 */
import { describe, expect, it } from "vitest";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import { MOCK_MODEL, MOCK_PROVIDER, writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";
import type { JsonlPeer } from "../../helpers/rpc-jsonl-peer.ts";
import {
	type OpenedSession,
	openWithTurn,
	RECORD_WAIT_MS,
	runTurn,
	startHost,
	stopHost,
} from "../../helpers/rpc-restart-retained-support.ts";
import { connectPeer, messageText, scratch, spawnRpc, waitForStderr } from "../../helpers/rpc-socket-host-support.ts";

interface Row {
	readonly sessionId: string;
	readonly durableSessionId?: string;
	readonly retain_on_disconnect?: boolean;
	readonly dormant?: boolean;
}

async function rows(peer: JsonlPeer, id: string): Promise<readonly Row[]> {
	const reply = await peer.request({ id, type: "list_sessions" });
	expect(reply.success).toBe(true);
	return (reply.data as { sessions: Row[] }).sessions;
}

async function rowOf(peer: JsonlPeer, session: OpenedSession, id: string): Promise<Row> {
	const row = (await rows(peer, id)).find((candidate) => candidate.durableSessionId === session.durableId);
	expect(row, `durable ${session.durableId} is not listed`).toBeDefined();
	return row ?? { sessionId: "" };
}

async function deliver(peer: JsonlPeer, session: OpenedSession, row: Row, message: string): Promise<void> {
	const attached = await peer.request({
		id: `attach-${message}`,
		type: "attach_session",
		sessionId: row.sessionId,
		durableSessionId: session.durableId,
	});
	expect(attached).toMatchObject({ success: true, data: { sessionId: row.sessionId, attached: true } });
	await runTurn(peer, row.sessionId, message);
	const transcript = await peer.request({ id: `messages-${message}`, type: "get_messages", sessionId: row.sessionId });
	const texts = ((transcript.data as { messages?: unknown[] }).messages ?? []).map(messageText);
	expect(texts).toEqual(expect.arrayContaining([session.prompt, message]));
}

describe.skipIf(process.platform === "win32")("a parked retained session stays listed (senpi#7609, senpi#6190)", () => {
	it("is listed after a restart, a read leaves it parked, and an attach by durable id loads and reaches it", async () => {
		const qa = scratch("dormant");
		const fake = await startFakeModelServer();
		writeRpcModelsJson(qa.agentDir, fake.origin);
		const first = await startHost(qa);
		const opener = await connectPeer(qa.socketPath);
		const idle = await openWithTurn(opener.peer, qa.cwd, "idle");
		const other = await openWithTurn(opener.peer, qa.cwd, "other");
		await stopHost(first, "SIGKILL");
		opener.socket.destroy();

		const successor = spawnRpc(
			["--mode", "rpc", "--listen", `unix://${qa.socketPath}`, "--provider", MOCK_PROVIDER, "--model", MOCK_MODEL],
			qa,
		);
		const classified = waitForStderr(successor, "0 reopened for work, 2 left parked");
		await waitForStderr(successor, `senpi rpc listening on unix://${qa.socketPath}`);
		await classified;
		const viewer = await connectPeer(qa.socketPath);
		try {
			const idleRow = await rowOf(viewer.peer, idle, "list-restored");
			expect(idleRow).toMatchObject({ dormant: true, retain_on_disconnect: true });
			expect(await rowOf(viewer.peer, other, "list-other")).toMatchObject({ dormant: true });

			const read = await viewer.peer.request({ id: "read", type: "get_state", sessionId: idleRow.sessionId });
			expect(read).toMatchObject({ success: false, error: "unknown_session" });
			expect(await rowOf(viewer.peer, idle, "list-after-read")).toMatchObject({ dormant: true });

			await deliver(viewer.peer, idle, idleRow, "delivered-after-restart");
			const loaded = await rowOf(viewer.peer, idle, "list-loaded");
			expect(loaded.sessionId).toBe(idleRow.sessionId);
			expect(loaded.dormant).toBeUndefined();
			expect((await rowOf(viewer.peer, other, "list-other-still")).dormant).toBe(true);

			const parked = viewer.peer.waitFor(
				(value) => value.type === "session_parked" && value.sessionId === idleRow.sessionId,
				RECORD_WAIT_MS,
			);
			const unloaded = await viewer.peer.request({
				id: "unload",
				type: "unload_session",
				sessionId: idleRow.sessionId,
			});
			expect(unloaded.success).toBe(true);
			await parked;
			const parkedRow = await rowOf(viewer.peer, idle, "list-unloaded");
			expect(parkedRow).toMatchObject({ dormant: true, retain_on_disconnect: true });
			await deliver(viewer.peer, idle, parkedRow, "delivered-after-unload");
		} finally {
			viewer.socket.destroy();
			await fake.close();
		}
	}, 240_000);
});
