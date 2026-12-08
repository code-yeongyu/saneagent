/**
 * senpi#6593: a move export refused because this host's own runtime still holds the session (it has not finished
 * stopping after release_session) must say so, not tell the caller to quit "another senpi process". Code stays
 * session_held. The detail is compared with the shipped copy, never re-spelled here.
 */
import { describe, expect, it } from "vitest";
import { holdSessionFile } from "../../../src/core/session-holders.ts";
import {
	HELD_HERE_STILL_STOPPING,
	HELD_HERE_STILL_STOPPING_NOTHING_CHANGED,
} from "../../../src/modes/rpc/session-move-commands.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";
import { devices, hostAndRelease, move } from "../rpc-move-session-support.ts";
import { SESSION_ID } from "../session-move-fixture.ts";

describe("move export while this host is still stopping the session (#6593)", () => {
	it("refuses session_held with the still-stopping detail when only this process holds the session", async () => {
		const fixture = await devices();
		await using rig = createInProcessRig(fixture.agentA);
		await hostAndRelease(rig, fixture.repoA, fixture.sessionPath, "move-6593");
		// This host's runtime has not run its last dispose step yet: its own hold is still published.
		const stopping = await holdSessionFile(fixture.sessionPath, SESSION_ID, { expectExisting: true });
		try {
			const refused = await move(rig, {
				op: "export",
				sessionPath: fixture.sessionPath,
				moveId: "move-6593",
				target: "device-b",
				droppedUserMessages: [],
			});
			expect(refused).toMatchObject({ success: false, error: "session_held" });
			expect(
				(refused as { errorData?: { detail?: unknown } }).errorData?.detail ??
					(refused as { detail?: unknown }).detail,
			).toBe(HELD_HERE_STILL_STOPPING);
		} finally {
			stopping.release();
		}
	});

	it("a refused finish after a made export does not claim the export was not made", async () => {
		const fixture = await devices();
		await using rig = createInProcessRig(fixture.agentA);
		await hostAndRelease(rig, fixture.repoA, fixture.sessionPath, "move-6593-finish");
		const exported = await move(rig, {
			op: "export",
			sessionPath: fixture.sessionPath,
			moveId: "move-6593-finish",
			target: "device-b",
			droppedUserMessages: [],
		});
		expect(exported).toMatchObject({ success: true });
		const stopping = await holdSessionFile(fixture.sessionPath, SESSION_ID, { expectExisting: true });
		try {
			const refused = await move(rig, {
				op: "finish",
				sessionPath: fixture.sessionPath,
				moveId: "move-6593-finish",
				answer: { state: "declined", reason: "cancelled" },
			});
			expect(refused).toMatchObject({ success: false, error: "session_held" });
			expect(
				(refused as { errorData?: { detail?: unknown } }).errorData?.detail ??
					(refused as { detail?: unknown }).detail,
			).toBe(HELD_HERE_STILL_STOPPING_NOTHING_CHANGED);
		} finally {
			stopping.release();
		}
	});
});
