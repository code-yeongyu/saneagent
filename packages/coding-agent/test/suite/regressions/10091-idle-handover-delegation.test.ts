/**
 * omo#10091 (security review N3): during the overlap a session the predecessor still runs is reached through the
 * successor's generation route. A delegated connection on the successor keeps exactly its grant across that route: one
 * granted only `observe` and `thread` attaches and reads the live session, and every drive or device_admin record is
 * refused, so it cannot steer, queue into, abort or reopen the predecessor's session. Real supervisors and hosts; the
 * handover and the viewer's declaration are the shared setup.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JsonlPeer } from "../../helpers/rpc-generation-support.ts";
import { dataOf, type HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { type HeldSession, heldTurn, OverlapLane, sessionRows } from "./10091-idle-handover-support.ts";

const NOT_GRANTED = { success: false, errorCode: "delegation_not_granted" };

describe.skipIf(process.platform === "win32")("omo#10091: a delegated viewer across the generation route", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let worker: JsonlPeer;
	let viewer: JsonlPeer;
	let live: HeldSession;
	let declared: unknown;

	beforeAll(async () => {
		const started = await lane.start("10091-viewer");
		host = started.host;
		worker = await lane.connect(host);
		live = await heldTurn(worker, started.held, host.qa.cwd, "live");
		await lane.handOver(host);
		viewer = await JsonlPeer.connectProven(host.qa.socket, host.qa.agentDir);
		lane.peers.push(viewer);
		declared = await viewer.request({
			id: "declare",
			type: "declare_delegation",
			principal: { deviceId: "10091-viewer" },
			granted: ["observe", "thread"],
		});
	}, 240_000);
	afterAll(() => lane.cleanup(), 120_000);

	it("attaches an observe-only viewer to the predecessor's live session and refuses every record that drives it", async () => {
		expect(declared).toMatchObject({ success: true });
		const row = (await sessionRows(viewer, "list")).find((candidate) => candidate.sessionPath === live.sessionFile);
		expect(row).toMatchObject({ hostInstanceId: host.instanceId, durableSessionId: live.durableId });
		const sessionId = row?.sessionId;
		expect(
			await viewer.request({ id: "attach", type: "attach_session", sessionId, durableSessionId: live.durableId }),
		).toMatchObject({ success: true });
		expect(dataOf(await viewer.request({ id: "read", type: "get_state", sessionId }))).toMatchObject({
			sessionId: live.durableId,
			isStreaming: true,
		});

		for (const record of [
			{ type: "prompt", message: "drive it" },
			{ type: "follow_up", message: "queue into it" },
			{ type: "steer", message: "steer it" },
			{ type: "abort" },
		])
			expect(await viewer.request({ id: `drive-${record.type}`, sessionId, ...record })).toMatchObject(NOT_GRANTED);
		expect(
			await viewer.request({ id: "reopen", type: "open_session", cwd: host.qa.cwd, sessionPath: live.sessionFile }),
		).toMatchObject(NOT_GRANTED);

		expect(
			dataOf(await worker.request({ id: "owner-read", type: "get_state", sessionId: live.sessionId })),
		).toMatchObject({ isStreaming: true });
		for (const read of ["get_follow_up_messages", "get_steering_messages"])
			expect(
				dataOf(await worker.request({ id: `owner-${read}`, type: read, sessionId: live.sessionId })),
			).toMatchObject({ messages: [] });
	});
});
