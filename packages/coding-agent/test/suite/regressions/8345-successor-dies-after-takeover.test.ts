// senpi#8345: a successor that dies AFTER it took the socket over loses no session. The sessions it held and the
// session the predecessor parks for it afterwards follow the existing recovery path: the next generation `ensure`
// starts reopens them by path from their durable files. Real supervisors; the kill is the only fault injected.
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { ensureHost } from "../../../src/modes/rpc/host-ensure.ts";
import { signalGeneration } from "../../../src/modes/rpc/host-stop.ts";
import type { HeldAnthropicModel, JsonlPeer } from "../../helpers/rpc-generation-support.ts";
import {
	generationEnv,
	openedSessionId,
	supervisorLaunch,
	waitForPidGone,
	type WireRecord,
} from "../../helpers/rpc-generation-support.ts";
import { dataOf, type HandoverRig } from "../../helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import {
	type HeldSession,
	heldTurn,
	OverlapLane,
	predecessorStallReport,
	type Successor,
} from "./8345-drain-overlap-support.ts";

/**
 * The successor generation dies whole: its supervisor AND the host child it runs. Killing only the supervisor leaves
 * the child to notice its parent is gone on its own time, and until it has, the next `ensure` rightly refuses
 * `host_stalled` (a generation whose child may still serve is never replaced, IS-5) - a race on the child's exit,
 * not the recovery this file proves.
 */
async function killGeneration(host: HandoverRig, successor: Successor): Promise<void> {
	const paths = createHostDaemonPaths({ socket: host.qa.socket, agentDir: host.qa.agentDir });
	const child = JSON.parse(await readFile(generationPaths(paths, successor.instanceId).childPidFile, "utf8")) as {
		pid: number;
	};
	expect(signalGeneration(successor.pid, "SIGKILL")).toBe(true);
	// The child may already have followed its supervisor out; either way it must be gone before the next ensure.
	signalGeneration(child.pid, "SIGKILL");
	for (const pid of [successor.pid, child.pid]) expect(await waitForPidGone(pid, 25_000)).toBe(true);
}

describe.skipIf(process.platform === "win32")("senpi#8345: the successor dies after it took over", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let held: HeldAnthropicModel;
	let worker: JsonlPeer;
	let running: HeldSession;
	let successor: Successor;
	let onSuccessorFile: string;
	// Set only when the case got to its end; a failed setup or case keeps its scratch as evidence (senpi#8453).
	let passed = false;

	beforeAll(async () => {
		({ host, held } = await lane.start("8345-successor-dies"));
		worker = await lane.connect(host);
		running = await heldTurn(worker, held, host.qa.cwd, "old");
		successor = await lane.handOver(host);
		const fresh = await lane.connect(host);
		const opened = await fresh.request({ id: "open-new", type: "open_session", cwd: host.qa.cwd });
		const newcomer = openedSessionId(opened);
		onSuccessorFile = ((opened.data as WireRecord).state as { sessionFile: string }).sessionFile;
		const ended = fresh.waitFor((record) => record.type === "agent_end" && record.sessionId === newcomer);
		await fresh.request({ id: "prompt-new", type: "prompt", sessionId: newcomer, message: "work on the successor" });
		await ended;
	}, 240_000);
	afterAll(() => lane.cleanup({ keepScratch: !passed }), 120_000);

	it("reopens both the successor's session and the predecessor's parked session on the next generation", async () => {
		await killGeneration(host, successor);

		const parked = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === running.sessionId,
		);
		const predecessorGone = waitForPidGone(host.firstPid, 25_000);
		held.release("old");
		expect(await parked).toMatchObject({ reason: "handoff_parked", sessionPath: running.sessionFile });
		const gone = await predecessorGone;
		expect(gone, gone ? undefined : await predecessorStallReport(host)).toBe(true);

		const next = await ensureHost({
			socket: host.qa.socket,
			agentDir: host.qa.agentDir,
			policy: { idleExitMs: 600_000 },
			hostArgs: [...host.buildB.hostArgs],
			env: generationEnv(host.qa),
			_test: { readinessTimeoutMs: 60_000, launch: supervisorLaunch },
		});
		lane.track(next.pid);
		const serving = await probeSandboxHost(host.qa);
		expect(serving?.instanceId).not.toBe(successor.instanceId);
		expect(serving?.instanceId).not.toBe(host.instanceId);

		const client = await lane.connect(host);
		for (const [file, text] of [
			[running.sessionFile, "old work"],
			[onSuccessorFile, "work on the successor"],
		] as const) {
			const reopened = openedSessionId(
				await client.request({ id: `reopen-${text}`, type: "open_session", cwd: host.qa.cwd, sessionPath: file }),
			);
			const messages = dataOf(
				await client.request({ id: `messages-${text}`, type: "get_messages", sessionId: reopened }),
			).messages as WireRecord[];
			const dump = JSON.stringify(messages.map((message) => [message.role, JSON.stringify(message.content)]));
			expect(
				messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes(text)),
				dump,
			).toHaveLength(1);
			expect(
				messages.filter((message) => message.role === "assistant"),
				dump,
			).toHaveLength(1);
		}
		passed = true;
	});
});
