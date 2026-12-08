// senpi#8345: a successor that dies AFTER it took the socket over loses no session. The sessions it held and the
// session the predecessor parks for it afterwards follow the existing recovery path: the next generation `ensure`
// starts reopens them by path from their durable files. Real supervisors; the kill is the only fault injected.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { type HeldSession, heldTurn, OverlapLane, type Successor } from "./8345-drain-overlap-support.ts";

describe.skipIf(process.platform === "win32")("senpi#8345: the successor dies after it took over", () => {
	const lane = new OverlapLane();
	let host: HandoverRig;
	let held: HeldAnthropicModel;
	let worker: JsonlPeer;
	let running: HeldSession;
	let successor: Successor;
	let onSuccessorFile: string;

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
	afterAll(() => lane.cleanup(), 120_000);

	it("reopens both the successor's session and the predecessor's parked session on the next generation", async () => {
		const dead = waitForPidGone(successor.pid, 25_000);
		expect(signalGeneration(successor.pid, "SIGKILL")).toBe(true);
		expect(await dead).toBe(true);

		const parked = worker.waitFor(
			(record) => record.type === "session_closed" && record.sessionId === running.sessionId,
		);
		const predecessorGone = waitForPidGone(host.firstPid, 25_000);
		held.release("old");
		expect(await parked).toMatchObject({ reason: "handoff_parked", sessionPath: running.sessionFile });
		expect(await predecessorGone).toBe(true);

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
	});
});
