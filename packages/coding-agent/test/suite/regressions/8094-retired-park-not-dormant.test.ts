/**
 * senpi#8094 (oh-my-openagent#16239): a retained session an unload parked kept its handover-parked record after
 * `retire_session`, and `list_sessions` listed every park as a dormant row without reading its retirement, so a closed
 * thread stayed listed live and idle for good. A retired session's park is cleared by the retire, by a listing, and by
 * any later read of the parks, whichever path spelling it was recorded under.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultSessionDir } from "../../../src/core/session-manager.ts";
import { recordRetirement } from "../../../src/core/session-retirement.ts";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import {
	readHandoverParkedSessions,
	recordHandoverParkedSession,
} from "../../../src/modes/rpc/host-handover-parked.ts";
import type { RpcCommand } from "../../../src/modes/rpc/rpc-types.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";

const ID = "0197f6e4-4cf9-7f44-a2d8-f8f7f49e8094";
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A host whose daemon dir holds the park an `unload_session` of a retained session leaves (`tearDownUnloaded`). */
async function parkedScene(parkPath: (sessionPath: string, base: string) => string = (path) => path) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "senpi-8094-")));
	dirs.push(base);
	const agentDir = join(base, "agent");
	const cwd = join(base, "repo");
	mkdirSync(cwd, { recursive: true });
	const sessionDir = getDefaultSessionDir(cwd, agentDir);
	mkdirSync(sessionDir, { recursive: true });
	const sessionPath = join(sessionDir, `2026-12-05T00-00-00-000Z_${ID}.jsonl`);
	writeFileSync(
		sessionPath,
		`${JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-12-05T00:00:00.000Z", cwd })}\n`,
	);
	const daemonDir = createHostDaemonPaths({ socket: join(base, "rpc.sock"), agentDir }).dir;
	mkdirSync(daemonDir, { recursive: true });
	await recordHandoverParkedSession(daemonDir, {
		sessionPath: parkPath(sessionPath, base),
		retainOnDisconnect: true,
		cwd,
		durableSessionId: ID,
	});
	const rig = createInProcessRig(agentDir, { handoverParkedDir: daemonDir });
	const parks = async () => (await readHandoverParkedSessions(daemonDir)).length;
	const send = async (command: Record<string, unknown>) => rig.router.handle({ id: "c", ...command } as RpcCommand);
	return { rig, agentDir, daemonDir, cwd, sessionPath, parks, send };
}

/** The listed dormant handle of the scene's session, read before the test changes what the listing reads. */
async function dormantHandleOf(scene: Awaited<ReturnType<typeof parkedScene>>): Promise<string> {
	const [row] = listed(await scene.rig.list());
	if (row === undefined || !("sessionId" in row) || typeof row.sessionId !== "string") throw new Error("not listed");
	return row.sessionId;
}

const listed = (rows: readonly object[]) =>
	rows.filter((row) => "durableSessionId" in row && row.durableSessionId === ID);

describe("a retired session leaves the dormant listing (senpi#8094)", () => {
	it("#given a retained session parked by an unload #when retire_session names it #then its park is gone and list_sessions no longer lists it", async () => {
		const scene = await parkedScene();
		await using _host = scene.rig;
		expect(listed(await scene.rig.list())).toMatchObject([{ dormant: true }]);

		const retired = await scene.send({ type: "retire_session", durableSessionId: ID });

		expect(retired).toMatchObject({ success: true, data: { alreadyRetired: false } });
		expect(await scene.parks()).toBe(0);
		expect(listed(await scene.rig.list())).toEqual([]);
	});

	it("#given a park whose session an earlier close already retired #when the host lists its sessions #then the row is not listed and the stale park is cleared", async () => {
		const scene = await parkedScene();
		await using _host = scene.rig;
		await recordRetirement(scene.agentDir, ID, "requested");

		expect(listed(await scene.rig.list())).toEqual([]);
		expect(await scene.parks()).toBe(0);
	});

	it("#given one park whose session file cannot be read beside a healthy park #when the host lists its sessions #then the healthy park is still listed", async () => {
		const scene = await parkedScene();
		await using _host = scene.rig;
		// A path under a regular file: reading its header fails ENOTDIR, which `sessionIdFromFile` does not swallow.
		await recordHandoverParkedSession(scene.daemonDir, {
			sessionPath: join(scene.sessionPath, "nested.jsonl"),
			retainOnDisconnect: true,
			cwd: scene.cwd,
		});

		expect(await scene.send({ type: "list_sessions" })).toMatchObject({ success: true });
		expect(listed(await scene.rig.list())).toMatchObject([{ dormant: true }]);
	});

	it("#given a park whose retirement marker is damaged #then list_sessions answers the typed refusal and a command on its handle does not wake it", async () => {
		const scene = await parkedScene();
		await using _host = scene.rig;
		const handle = await dormantHandleOf(scene);
		mkdirSync(join(scene.agentDir, "retired-sessions"), { recursive: true });
		writeFileSync(join(scene.agentDir, "retired-sessions", `${ID}.json`), "{");

		expect(await scene.send({ type: "list_sessions" })).toMatchObject({
			success: false,
			errorCode: "retirement_marker_unavailable",
		});
		// A woken session would answer `outcome: "unloaded"`; a handle nothing loaded is refused as unknown.
		expect(await scene.send({ type: "unload_session", sessionId: handle })).toMatchObject({
			data: { outcome: "refused", detail: "unknown_session" },
		});

		expect(scene.rig.registry.list()).toEqual([]);
		expect(await scene.parks()).toBe(1);
	});

	it("#given the dormant handle of a session retired after it was listed #when a command names that handle #then the session is not woken and its park is cleared", async () => {
		const scene = await parkedScene();
		await using _host = scene.rig;
		const handle = await dormantHandleOf(scene);
		await recordRetirement(scene.agentDir, ID, "requested");

		// A woken session would answer `outcome: "unloaded"`; a handle nothing loaded is refused as unknown.
		expect(await scene.send({ type: "unload_session", sessionId: handle })).toMatchObject({
			data: { outcome: "refused", detail: "unknown_session" },
		});

		expect(scene.rig.registry.list()).toEqual([]);
		expect(await scene.parks()).toBe(0);
	});

	it.skipIf(process.platform === "win32")(
		"#given a park recorded under another spelling of the session's path #when retire_session names it #then that park is cleared too",
		async () => {
			const scene = await parkedScene((sessionPath, base) => {
				const alias = join(base, "alias");
				symlinkSync(join(base, "agent"), alias);
				return sessionPath.replace(join(base, "agent"), alias);
			});
			await using _host = scene.rig;
			expect(await scene.parks()).toBe(1);

			expect(await scene.send({ type: "retire_session", durableSessionId: ID })).toMatchObject({ success: true });

			expect(await scene.parks()).toBe(0);
			expect(existsSync(join(scene.agentDir, "sessions"))).toBe(true);
		},
	);
});
