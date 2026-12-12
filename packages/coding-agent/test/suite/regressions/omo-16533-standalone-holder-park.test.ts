/**
 * oh-my-openagent#16533: a shared host opened, parked and on every restart re-adopted a session a standalone TUI runs.
 * A host never records, keeps or restores a park of a session a live standalone process holds.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getDefaultSessionDir } from "../../../src/core/session-manager.ts";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import {
	readHandoverParkedSessions,
	recordHandoverParkedSession,
} from "../../../src/modes/rpc/host-handover-parked.ts";
import { reopenHandoverParkedSessions } from "../../../src/modes/rpc/host-handover-reopen.ts";
import type { RpcCommand } from "../../../src/modes/rpc/rpc-types.ts";
import type { RouterContext } from "../../../src/modes/rpc/session-router-context.ts";
import { recordRetainedSession } from "../../../src/modes/rpc/session-router-residency.ts";
import type { RpcSessionEntry } from "../../../src/modes/rpc/session-registry-types.ts";
import { createInProcessRig } from "../rpc-inprocess-host-support.ts";
import {
	cleanupIssue2184,
	isolateAgentDir,
	SESSION_ID,
	spawnModuleChild,
	srcUrl,
	tempDir,
	writeSession,
} from "./issue-2184-support.ts";

beforeEach(isolateAgentDir);
afterEach(cleanupIssue2184);

function scene() {
	const root = tempDir("senpi-16533-");
	const agentDir = join(root, "agent");
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	const sessionPath = writeSession(getDefaultSessionDir(cwd), cwd);
	const socket = join(root, "rpc.sock");
	const daemonDir = createHostDaemonPaths({ socket, agentDir }).dir;
	mkdirSync(daemonDir, { recursive: true });
	const parks = async () => (await readHandoverParkedSessions(daemonDir)).map((entry) => entry.sessionPath);
	const park = () =>
		recordHandoverParkedSession(daemonDir, {
			sessionPath,
			retainOnDisconnect: true,
			cwd,
			durableSessionId: SESSION_ID,
			live: true,
		});
	return { agentDir, cwd, sessionPath, socket, daemonDir, parks, park };
}

async function standaloneHolder(sessionPath: string, cwd: string) {
	const holder = spawnModuleChild(
		[
			`const { holdSessionFile } = await import(${JSON.stringify(srcUrl("core/session-holders.ts"))});`,
			`await holdSessionFile(${JSON.stringify(sessionPath)}, ${JSON.stringify(SESSION_ID)}, { cwd: ${JSON.stringify(cwd)}, expectExisting: true });`,
			'process.stdout.write("HELD\\n");',
			'process.stdin.on("data", () => {});',
		].join("\n"),
	);
	await holder.line("HELD");
	return holder;
}

describe("a session a live standalone process holds stays its own (oh-my-openagent#16533)", () => {
	it("#given a live standalone holder #when the host parks the session #then no park is written and an earlier one is cleared", async () => {
		const { cwd, sessionPath, daemonDir, parks, park } = scene();
		await standaloneHolder(sessionPath, cwd);
		await park();
		const host = { handoverParkedDir: daemonDir, registry: {}, defaults: {} } as unknown as RouterContext;
		const entry = { durableSessionId: SESSION_ID } as unknown as RpcSessionEntry;

		await recordRetainedSession(host, entry, sessionPath, false, true);

		expect(await parks()).toEqual([]);
		expect(entry.recordedPath).toBeUndefined();
	});

	it("#given a live standalone holder #when a client opens the session retained on the host #then the open is refused and nothing is parked", async () => {
		const { agentDir, cwd, sessionPath, daemonDir, parks } = scene();
		await standaloneHolder(sessionPath, cwd);
		await using rig = createInProcessRig(agentDir, { handoverParkedDir: daemonDir });

		const opened = await rig.router.handle({
			id: "open",
			type: "open_session",
			cwd,
			sessionPath,
			retain_on_disconnect: true,
		} as RpcCommand);

		expect(opened).toMatchObject({ success: false, error: "session_held" });
		expect(await parks()).toEqual([]);
	});

	it("#given the standalone holder died #when a client opens the session retained on the host #then the host adopts and parks it", async () => {
		const { agentDir, cwd, sessionPath, daemonDir, parks } = scene();
		const holder = await standaloneHolder(sessionPath, cwd);
		holder.child.kill("SIGKILL");
		await holder.exit();
		await using rig = createInProcessRig(agentDir, { handoverParkedDir: daemonDir });

		await rig.router.handle({
			id: "open",
			type: "open_session",
			cwd,
			sessionPath,
			retain_on_disconnect: true,
		} as RpcCommand);

		expect(await parks()).toEqual([sessionPath]);
	});

	it("#given an inherited live park of a session a standalone process holds #when the successor restores its parks #then the park is dropped and never opened", async () => {
		const { agentDir, cwd, sessionPath, socket, parks, park } = scene();
		await standaloneHolder(sessionPath, cwd);
		await park();
		const opened: string[] = [];

		await reopenHandoverParkedSessions(
			async (entry) => {
				opened.push(entry.sessionPath);
			},
			agentDir,
			socket,
			{ hostInstance: "successor" },
		);

		expect(opened).toEqual([]);
		expect(await parks()).toEqual([]);
	});
});
