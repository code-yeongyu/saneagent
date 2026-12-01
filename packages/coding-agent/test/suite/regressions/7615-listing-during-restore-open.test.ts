/**
 * senpi#7615: a `list_sessions` answered while the restore was opening a parked session left that session out. The
 * listing read the loaded rows first and the parks after its file reads; a session whose open registered in between was
 * dropped from the parks as loaded and was missing from the loaded rows read earlier. A restarted host's client saw
 * an incomplete listing (`rpc-host-restart-retained` failed intermittently on it). Every listing names each retained
 * session once: as its loaded row, or as its parked row.
 */
import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import type { RpcResponse } from "../../../src/modes/rpc/rpc-types.ts";
import { cleanupParkHosts, parkedEntry, parkHost, parkScratch, within } from "./7020-live-park-support.ts";

// The listing's stat of one parked session file holds until the test releases it, so the reopen lands inside the
// listing deterministically, where a loaded host's timing put it only sometimes.
const statGate = vi.hoisted(() => ({
	path: undefined as string | undefined,
	entered: () => {},
	released: Promise.resolve(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const stat = async (...args: Parameters<typeof actual.stat>) => {
		if (statGate.path !== undefined && args[0] === statGate.path) {
			statGate.path = undefined;
			statGate.entered();
			await statGate.released;
		}
		return actual.stat(...args);
	};
	return { ...actual, default: { ...actual, stat }, stat };
});

afterEach(cleanupParkHosts);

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
		const entered = new Promise<void>((resolve) => {
			statGate.entered = resolve;
		});
		statGate.released = new Promise<void>((resolve) => {
			release = resolve;
		});
		statGate.path = sessionPath;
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
