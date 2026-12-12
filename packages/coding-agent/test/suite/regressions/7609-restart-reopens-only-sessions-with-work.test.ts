/**
 * senpi#7609: a host killed with 57 resident retained sessions came back and loaded all 57, though only 11 had work to
 * resume. A restarted host now reopens only the sessions whose records on disk show work (or cannot prove there is
 * none); every other one stays a plain park, which later generations leave alone and a client wakes by attaching.
 */
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { BOOT_INSTANT_TOLERANCE_MS } from "../../../src/core/extensions/builtin/terminal/process-identity.ts";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import {
	readHandoverParkedSessions,
	recordHandoverParkedSession,
} from "../../../src/modes/rpc/host-handover-parked.ts";
import { reopenHandoverParkedSessions } from "../../../src/modes/rpc/host-handover-reopen.ts";
import { currentResidentWriter } from "../../../src/modes/rpc/host-handover-resident-writer.ts";
import { RpcSessionRegistryError } from "../../../src/modes/rpc/session-registry.ts";
import { cleanupParkHosts, type ParkHost, parkHost, parkScratch } from "./7020-live-park-support.ts";
import {
	type CustomRecord,
	holdAdded,
	humanWait,
	lifecycle,
	notice,
	writePendingPrompt,
	writeSessionFile,
	writeWaitingLoop,
} from "./7609-park-work-support.ts";

afterEach(cleanupParkHosts);

interface Resident {
	readonly name: string;
	readonly resume: boolean;
	readonly records: (id: string) => CustomRecord[];
	readonly outside?: "loop" | "schedule";
}

/** One resident session per row of the "what counts as work" table, in its order. */
const RESIDENTS: readonly Resident[] = [
	{ name: "no-record", resume: true, records: () => [] },
	{
		name: "run-active",
		resume: true,
		records: (id) => [lifecycle(id, 2, { state: "running", runActive: true, epochSealed: false, runId: "run-1" })],
	},
	{
		name: "cut-run",
		resume: true,
		records: (id) => [
			lifecycle(id, 2, {
				state: "waiting_human",
				waitingOn: { children: 0, background: [], human: [humanWait(id, "interrupted_run")] },
			}),
		],
	},
	{
		name: "held-with-monitor",
		resume: true,
		records: (id) => [
			holdAdded("unattended"),
			lifecycle(id, 2, {
				state: "held",
				holds: [{ kind: "unattended", since: "2026-11-29T00:00:00.000Z" }],
				waitingOn: { children: 0, background: [{ source: "monitor", activeCount: 1 }], human: [] },
			}),
		],
	},
	{
		name: "waiting-children",
		resume: true,
		records: (id) => [
			lifecycle(id, 2, { state: "waiting_children", waitingOn: { children: 1, background: [], human: [] } }),
		],
	},
	{
		name: "drain-held-wake",
		resume: true,
		records: (id) => [holdAdded("host-drain"), notice("n-1"), lifecycle(id, 2, { state: "held" })],
	},
	{
		name: "notice-held",
		resume: true,
		records: (id) => [holdAdded("unattended"), notice("n-1"), lifecycle(id, 2, { state: "held" })],
	},
	{ name: "held-unexplained", resume: true, records: (id) => [lifecycle(id, 2, { state: "held" })] },
	{ name: "loop-waiting", resume: true, records: (id) => [lifecycle(id, 2)], outside: "loop" },
	{ name: "prompt-scheduled", resume: true, records: (id) => [lifecycle(id, 2)], outside: "schedule" },
	{
		name: "held-unattended",
		resume: false,
		records: (id) => [holdAdded("unattended"), lifecycle(id, 2, { state: "held" })],
	},
	// senpi#8551: a handoff drain holds every open session, so its hold alone is not work.
	{
		name: "drain-held",
		resume: false,
		records: (id) => [holdAdded("host-drain"), lifecycle(id, 2, { state: "held" })],
	},
	{
		name: "held-closing",
		resume: false,
		records: (id) => [holdAdded("closing"), lifecycle(id, 2, { state: "held" })],
	},
	{
		name: "waiting-human",
		resume: false,
		records: (id) => [
			lifecycle(id, 2, {
				state: "waiting_human",
				waitingOn: { children: 0, background: [], human: [humanWait(id, "question")] },
			}),
		],
	},
	{ name: "paused", resume: false, records: (id) => [lifecycle(id, 2, { state: "paused" })] },
	{ name: "done", resume: false, records: (id) => [lifecycle(id, 1), lifecycle(id, 2)] },
	{ name: "failed", resume: false, records: (id) => [lifecycle(id, 2, { state: "failed" })] },
	{ name: "cancelled", resume: false, records: (id) => [lifecycle(id, 2, { state: "cancelled" })] },
];

const durableId = (index: number): string => `76090000-0000-4000-8000-${index.toString().padStart(12, "0")}`;

/** The predecessor was killed: every resident session's park is live and stamped with a writer that is gone. */
async function killedPredecessor(): Promise<{ dir: string; socket: string; daemonDir: string; paths: string[] }> {
	const { dir } = await parkScratch();
	const socket = join(dir, "host.sock");
	const daemonDir = createHostDaemonPaths({ socket, agentDir: dir }).dir;
	const writer = await currentResidentWriter();
	const gone = { ...writer, processStartedAtMs: writer.processStartedAtMs - 10 * BOOT_INSTANT_TOLERANCE_MS };
	const paths: string[] = [];
	for (const [index, resident] of RESIDENTS.entries()) {
		const id = durableId(index);
		const path = join(dir, `${resident.name}.jsonl`);
		paths.push(path);
		await writeSessionFile(path, id, dir, resident.records(id));
		if (resident.outside === "loop") await writeWaitingLoop(path, id);
		if (resident.outside === "schedule") await writePendingPrompt(dir, path, id);
		await recordHandoverParkedSession(daemonDir, {
			sessionPath: path,
			durableSessionId: id,
			retainOnDisconnect: true,
			cwd: dir,
			parkedBy: "76090000-predecessor",
			residentWriter: gone,
			live: true,
		});
	}
	return { dir, socket, daemonDir, paths };
}

async function restore(dir: string, socket: string, daemonDir: string, instance: string): Promise<ParkHost> {
	const successor = await parkHost(dir, daemonDir);
	let passes = 0;
	await reopenHandoverParkedSessions(
		async (entry) => {
			const refused = await successor.router.reopenParked(entry);
			if (refused !== undefined) throw new Error(`reopen refused: ${JSON.stringify(refused)}`);
		},
		dir,
		socket,
		{ hostInstance: instance, shouldReopen: () => passes++ === 0 },
	);
	return successor;
}

const loadedPaths = (host: ParkHost): string[] =>
	host.registry
		.list()
		.flatMap((row) => (row.sessionPath === undefined ? [] : [row.sessionPath]))
		.sort();

it("reopens only the resident sessions with work, and leaves every other one a plain park for good", async () => {
	const { dir, socket, daemonDir, paths } = await killedPredecessor();
	const withWork = paths.filter((_, index) => RESIDENTS[index]?.resume).sort();
	const idle = paths.filter((_, index) => !RESIDENTS[index]?.resume);

	const successor = await restore(dir, socket, daemonDir, "76090000-successor");
	expect(loadedPaths(successor)).toEqual(withWork);
	const parks = await readHandoverParkedSessions(daemonDir);
	for (const path of idle) {
		const index = paths.indexOf(path);
		expect(parks.find((park) => park.sessionPath === path)).toEqual({
			sessionPath: path,
			durableSessionId: durableId(index),
			retainOnDisconnect: true,
			cwd: dir,
			parkedBy: "76090000-predecessor",
		});
	}

	// The next generation inherits those parks and opens none of them.
	const next = await restore(dir, socket, daemonDir, "76090000-next");
	expect(loadedPaths(next)).toEqual([]);
	const after = await readHandoverParkedSessions(daemonDir);
	for (const path of idle) expect(after.find((park) => park.sessionPath === path)?.live).toBeUndefined();
});

it("classifies a park once per watch while its open waits on the holder of its path", async () => {
	const { dir } = await parkScratch();
	const socket = join(dir, "host.sock");
	const daemonDir = createHostDaemonPaths({ socket, agentDir: dir }).dir;
	const path = join(dir, "held-path.jsonl");
	const id = durableId(1);
	await writeSessionFile(path, id, dir, [lifecycle(id, 2, { state: "running" })]);
	await recordHandoverParkedSession(daemonDir, {
		sessionPath: path,
		durableSessionId: id,
		retainOnDisconnect: true,
		cwd: dir,
		parkedBy: "76090000-predecessor",
		live: true,
	});
	let opens = 0;
	let checks = 0;
	await reopenHandoverParkedSessions(
		async () => {
			opens++;
			if (opens > 1) return;
			// The records change while the path is held: classifying the park again would find no work and park it.
			await writeSessionFile(path, id, dir, [lifecycle(id, 3)]);
			throw new RpcSessionRegistryError("session_path_in_use");
		},
		dir,
		socket,
		{ hostInstance: "76090000-successor", shouldReopen: () => checks++ < 3 },
	);
	expect(opens).toBe(2);
	expect((await readHandoverParkedSessions(daemonDir))[0]?.live).toBe(true);
});

it("loads a parked session once for every attach that names it, and still refuses an id nobody holds", async () => {
	const { dir, socket, daemonDir, paths } = await killedPredecessor();
	const successor = await restore(dir, socket, daemonDir, "76090000-successor");
	const index = RESIDENTS.findIndex((resident) => resident.name === "done");
	const path = paths[index];
	const attach = { type: "attach_session", sessionId: "rpc-1", durableSessionId: durableId(index) } as const;

	const replies = await Promise.all([
		successor.send({ ...attach, id: "a" }, "first"),
		successor.send({ ...attach, id: "b" }, "second"),
	]);

	const rows = successor.registry.list().filter((row) => row.sessionPath === path);
	expect(rows).toHaveLength(1);
	for (const reply of replies)
		expect(reply).toMatchObject({ success: true, data: { sessionId: rows[0]?.sessionId, attached: true } });
	expect(successor.registry.peek(rows[0]?.sessionId ?? "")?.attachments).toBe(2);
	const park = (await readHandoverParkedSessions(daemonDir)).find((entry) => entry.sessionPath === path);
	expect(park?.live).toBe(true);
	expect(park?.residentWriter).toBeDefined();
	expect(park?.parkedBy).not.toBe("76090000-predecessor");

	const unknown = await successor.send(
		{ ...attach, id: "c", sessionId: "rpc-999", durableSessionId: durableId(999) },
		"third",
	);
	expect(unknown).toMatchObject({ success: false, error: "unknown_session" });
});
