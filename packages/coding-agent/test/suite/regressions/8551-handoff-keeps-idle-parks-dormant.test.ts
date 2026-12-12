/**
 * senpi#8551: a generation handoff's drain holds automatic turns on every open session, and that `host-drain` hold
 * must not read as work to the successor. Idle retained sessions stay parked on disk (dormant rows) after the handoff,
 * and a session addressed later loads on demand with its history and without the drain's pause.
 */
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import { JsonlPeer } from "../../helpers/rpc-generation-support.ts";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import {
	endpointScratch,
	hostArgs,
	hostEnv,
	realHost,
	supervisorLaunch,
	sweepEndpointScratches,
	tracked,
	trackSupervisor,
} from "../../helpers/rpc-host-endpoint-scratch.ts";
import { type OpenedSession, openWithTurn } from "../../helpers/rpc-restart-retained-support.ts";
import { connectPeer, messageText } from "../../helpers/rpc-socket-host-support.ts";

afterEach(sweepEndpointScratches, 180_000);

interface Row {
	readonly sessionId: string;
	readonly durableSessionId?: string;
	readonly dormant?: boolean;
}

const IDLE_SESSIONS = 3;
const TAKEOVER_WAIT_MS = 20_000;

/** The successor's rows of `sessions`, read once its takeover has settled (no `handover` progress) and lists them all. */
async function settledRows(socket: string, sessions: readonly OpenedSession[]): Promise<readonly Row[]> {
	const deadline = Date.now() + TAKEOVER_WAIT_MS;
	for (let poll = 0; ; poll++) {
		const lister = await JsonlPeer.connect(socket);
		try {
			const reply = await lister.request({ id: `list-${poll}`, type: "list_sessions", include_workers: true });
			const data = reply.data as { sessions: Row[]; handover?: unknown };
			const ours = data.sessions.filter((row) => sessions.some((s) => s.durableId === row.durableSessionId));
			if (data.handover === undefined && ours.length === sessions.length) return ours;
			if (Date.now() >= deadline) throw new Error(`takeover never settled: ${JSON.stringify(data)}`);
		} finally {
			lister.destroy();
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}

describe.skipIf(process.platform === "win32")("a handoff keeps idle retained sessions parked (senpi#8551)", () => {
	it("loads none of them, and an addressed one loads with its history and no drain pause", async () => {
		const model = await startFakeModelServer();
		try {
			const qa = endpointScratch("h8551", model.origin);
			await realHost(qa, qa.legacy);
			const opener = await connectPeer(qa.legacy);
			const sessions: OpenedSession[] = [];
			try {
				for (let index = 0; index < IDLE_SESSIONS; index++)
					sessions.push(await openWithTurn(opener.peer, qa.cwd, `idle-${index}`));
			} finally {
				opener.socket.destroy();
			}

			const handed = await handoffHost({
				socket: qa.legacy,
				agentDir: qa.agentDir,
				hostArgs: hostArgs(),
				env: hostEnv(qa),
				_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000 },
			});
			if (handed.action !== "handoff") throw new Error(`handoff refused: ${JSON.stringify(handed)}`);
			trackSupervisor(handed.pid);

			const rows = await settledRows(qa.legacy, sessions);
			const loaded = rows.filter((row) => row.dormant !== true).map((row) => row.durableSessionId);
			expect(loaded, "the successor loaded idle sessions it had no work for").toEqual([]);
			for (const session of sessions) expect(existsSync(session.sessionFile)).toBe(true);

			const target = sessions[0];
			const row = rows.find((candidate) => candidate.durableSessionId === target?.durableId);
			if (target === undefined || row === undefined) throw new Error("no row for the addressed session");
			const viewer = await JsonlPeer.connect(qa.legacy);
			tracked.peers.push(viewer);
			const attached = await viewer.request({
				id: "attach",
				type: "attach_session",
				sessionId: row.sessionId,
				durableSessionId: target.durableId,
			});
			expect(attached).toMatchObject({ success: true, data: { sessionId: row.sessionId, attached: true } });
			const transcript = await viewer.request({ id: "messages", type: "get_messages", sessionId: row.sessionId });
			const texts = ((transcript.data as { messages?: unknown[] }).messages ?? []).map(messageText);
			expect(texts).toContain(target.prompt);
			const state = await viewer.request({ id: "state", type: "get_state", sessionId: row.sessionId });
			const holds = (state.data as { holds?: Array<{ key: string }> }).holds ?? [];
			expect(holds.map((hold) => hold.key)).not.toContain("host-drain");

			const others = (await settledRows(qa.legacy, sessions)).filter((r) => r.durableSessionId !== target.durableId);
			expect(
				others.every((other) => other.dormant === true),
				"waking one park loaded others",
			).toBe(true);
		} finally {
			await model.close();
		}
	});
});
