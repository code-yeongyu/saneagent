/**
 * senpi#7426: a successor host restored every session its predecessor had ever parked, so one host went from 14 to 51
 * retained sessions after a handoff and its memory grew with them. The restore now reopens only the parks that were
 * live when their host ended; a session the predecessor had already put away stays parked until a client opens it.
 */
import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import {
	readHandoverParkedSessions,
	recordHandoverParkedSession,
} from "../../../src/modes/rpc/host-handover-parked.ts";
import { reopenHandoverParkedSessions } from "../../../src/modes/rpc/host-handover-reopen.ts";
import { cleanupParkHosts, parkedEntry, parkHost, parkScratch } from "./7020-live-park-support.ts";

afterEach(cleanupParkHosts);

function transcriptHeader(id: string, cwd: string): string {
	return `${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(0).toISOString(), cwd })}\n`;
}

describe("a restore after a handoff (senpi#7426)", () => {
	it("reopens the session that was live, leaves the idle-swept one parked, and opens that one when a client asks", async () => {
		const { dir, sessionPath: idlePath } = await parkScratch();
		const socket = `${dir}/host.sock`;
		const daemonDir = createHostDaemonPaths({ socket, agentDir: dir }).dir;

		// The predecessor had put one retained session away with its idle sweep: a park that is not live.
		const predecessor = await parkHost(dir, daemonDir);
		await predecessor.open(idlePath);
		await predecessor.idleSweep();
		await predecessor.dispose();
		expect((await parkedEntry(daemonDir, idlePath)).live).toBeUndefined();
		// The faux session never answered, so it wrote no transcript; a real parked session has one on disk.
		await writeFile(idlePath, transcriptHeader("74260000-0000-4000-8000-000000000001", dir), "utf8");

		// A second session was live when the predecessor's drain parked it.
		const livePath = `${dir}/live.jsonl`;
		await writeFile(livePath, transcriptHeader("74260000-0000-4000-8000-000000000002", dir), "utf8");
		await recordHandoverParkedSession(daemonDir, {
			sessionPath: livePath,
			durableSessionId: "74260000-0000-4000-8000-000000000002",
			retainOnDisconnect: true,
			cwd: dir,
			live: true,
		});

		// Both parks were written by a predecessor instance; this host, the successor, wrote neither of them.
		const predecessorInstance = "74260000-predecessor";
		for (const entry of await readHandoverParkedSessions(daemonDir))
			await recordHandoverParkedSession(daemonDir, { ...entry, parkedBy: predecessorInstance });

		// The successor's restore: one pass of its reopen watch, opening through its real router.
		const successor = await parkHost(dir, daemonDir);
		const reopened: string[] = [];
		let passes = 0;
		await reopenHandoverParkedSessions(
			async (entry) => {
				reopened.push(entry.sessionPath);
				const refused = await successor.router.reopenParked(entry);
				if (refused !== undefined) throw new Error(`reopen refused: ${JSON.stringify(refused)}`);
			},
			dir,
			socket,
			{ hostInstance: "successor", shouldReopen: () => passes++ === 0 },
		);

		expect(reopened).toEqual([livePath]);
		expect(successor.registry.list().map((row) => row.sessionPath)).toEqual([livePath]);
		const idlePark = (await readHandoverParkedSessions(daemonDir)).find((entry) => entry.sessionPath === idlePath);
		expect(idlePark).toBeDefined();
		expect(idlePark?.live).toBeUndefined();
		expect(idlePark?.residentWriter).toBeUndefined();

		// The idle-swept session is still there for its client: opening it by path loads it on the successor.
		await successor.open(idlePath);
		expect(successor.registry.list().map((row) => row.sessionPath)).toContain(idlePath);
	});
});
