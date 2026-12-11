import { describe, expect, it } from "vitest";
import { OWNER, startPresenceRig } from "./presence-host-support.ts";

const sessionIdOf = (opened: Record<string, unknown>): string => String(opened.sessionId);

// senpi#8522: a headless engine runs for days; presence must forget a session the host closed, or every closed
// session stays tracked (and keeps being paused) for the life of the process.
describe("headless presence forgets a closed session (senpi#8522)", () => {
	it("a hand going offline after its sessions closed pauses none of them", async () => {
		await using rig = await startPresenceRig();
		rig.connect("a");
		for (let session = 0; session < 3; session++) {
			const opened = await rig.open("a", rig.handCwd("hand-1"));
			await rig.close("a", sessionIdOf(opened));
		}

		await rig.presence.machineOffline("hand-1");

		expect(await rig.storeRecords()).toEqual([]);
	}, 60_000);

	it("a session closed while paused resumes its open pause, so a restart recovers nothing for it", async () => {
		await using rig = await startPresenceRig();
		rig.connect("a");
		await rig.presence.machineOffline(OWNER);
		const opened = await rig.open("a", rig.fusedCwd);

		await rig.close("a", sessionIdOf(opened));
		await rig.presence.machineOnline(OWNER);

		expect((await rig.storeRecords()).map(({ kind }) => kind)).toEqual(["presence.pause", "presence.resume"]);
		await rig.presence.machineOffline(OWNER);
		expect((await rig.storeRecords()).map(({ kind }) => kind)).toEqual(["presence.pause", "presence.resume"]);
	}, 60_000);
});
