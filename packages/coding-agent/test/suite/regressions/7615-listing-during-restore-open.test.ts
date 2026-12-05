/**
 * senpi#7615: a `list_sessions` answered while the restore was opening a parked session left that session out. The
 * listing read the loaded rows first and the parks after its file reads; a session whose open registered in between was
 * dropped from the parks as loaded and was missing from the loaded rows read earlier. A restarted host's client saw
 * an incomplete listing (`rpc-host-restart-retained` failed intermittently on it). Every listing names each retained
 * session once: as its loaded row, or as its parked row.
 */
import fsPromises, { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import type { RpcResponse } from "../../../src/modes/rpc/rpc-types.ts";
import { cleanupParkHosts, parkedEntry, parkHost, parkScratch, within } from "./7020-live-park-support.ts";

/**
 * Holds the listing's stat of `path` until `released` settles, so the reopen lands inside the listing
 * deterministically, where a loaded host's timing put it only sometimes. Resolves once that stat has started.
 */
function holdStatOf(path: string, released: Promise<void>): Promise<void> {
	const realStat = fsPromises.stat;
	let held = false;
	return new Promise((entered) => {
		vi.spyOn(fsPromises, "stat").mockImplementation((async (...args: Parameters<typeof realStat>) => {
			if (!held && args[0] === path) {
				held = true;
				entered();
				await released;
			}
			return realStat(...args);
		}) as typeof realStat);
		// The router imports the named export; point it at the spy too.
		syncBuiltinESMExports();
	});
}

afterEach(async () => {
	try {
		await cleanupParkHosts();
	} finally {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	}
});

const DURABLE_ID = "76150000-0000-4000-8000-000000000001";

describe("a listing while the restore opens a parked session (senpi#7615)", () => {
	it("lists the session exactly once when its open registers between the listing's reads", async () => {
		const { dir, daemonDir, sessionPath } = await parkScratch();
		await writeFile(
			sessionPath,
			`${JSON.stringify({ type: "session", version: 3, id: DURABLE_ID, timestamp: new Date(0).toISOString(), cwd: dir })}\n`,
			"utf8",
		);
		await recordHandoverParkedSession(daemonDir, {
			sessionPath,
			durableSessionId: DURABLE_ID,
			retainOnDisconnect: true,
			cwd: dir,
			live: true,
			parkedBy: "76150000-predecessor",
		});
		const successor = await parkHost(dir, daemonDir);

		let release = (): void => {};
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const entered = holdStatOf(sessionPath, released);
		const listing = successor.send({ id: "list", type: "list_sessions" }) as Promise<RpcResponse>;
		await within(entered, 10_000, "the listing's read of the parked session file");

		// The restore opens the park while the listing is between its reads.
		expect(await successor.router.reopenParked(await parkedEntry(daemonDir, sessionPath))).toBeUndefined();
		release();

		const reply = await within(listing, 10_000, "the listing");
		expect(reply.success).toBe(true);
		const rows = (
			reply as { data: { sessions: Array<{ durableSessionId?: string; retain_on_disconnect?: boolean }> } }
		).data.sessions;
		const listed = rows.filter((row) => row.durableSessionId === DURABLE_ID);
		expect(listed).toHaveLength(1);
		expect(listed[0]?.retain_on_disconnect).toBe(true);
	});
});
