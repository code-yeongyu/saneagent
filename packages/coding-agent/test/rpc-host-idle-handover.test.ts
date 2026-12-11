import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { readHostStatus } from "../src/modes/rpc/host-status.ts";
import { signalGeneration } from "../src/modes/rpc/host-stop.ts";
import {
	type GenerationScratch,
	type JsonlPeer,
	reapProcessesUnder,
	waitForPidGone,
} from "./helpers/rpc-generation-support.ts";
import { beginHandoverCommand, connect, dataOf, startHandoverRig } from "./helpers/rpc-idle-handover-support.ts";
import { probeSandboxHost } from "./helpers/rpc-sandbox-host.ts";

const scratches: GenerationScratch[] = [];
const peers: JsonlPeer[] = [];
const pids: number[] = [];

afterEach(async () => {
	for (const peer of peers.splice(0)) peer.destroy();
	for (const pid of pids.splice(0)) if (signalGeneration(pid, "SIGKILL")) await waitForPidGone(pid, 20_000);
	for (const qa of scratches.splice(0)) {
		await reapProcessesUnder(qa.root);
		await rm(qa.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
}, 120_000);

describe.skipIf(process.platform === "win32")("conditional idle handover between runtimes", () => {
	it("reports the runtime it loaded and hands over at once when it holds no session", async () => {
		const rig = await startHandoverRig("ih-empty");
		scratches.push(rig.qa);
		pids.push(rig.firstPid);
		const before = await readHostStatus({ socket: rig.qa.socket, agentDir: rig.qa.agentDir });
		expect(before.runtimeBuildId).toBe(rig.buildA.runtimeBuildId);
		expect(before.capabilities).toContain("runtime_identity_handover");

		const caller = await connect(rig, peers);
		const answer = dataOf(await caller.request(beginHandoverCommand(rig), 120_000));

		expect(answer).toMatchObject({ operation_id: "op-1", state: "handover_completed" });
		const successor = answer.successor as { pid: number; runtimeBuildId: string };
		pids.push(successor.pid);
		expect(successor.runtimeBuildId).toBe(rig.buildB.runtimeBuildId);
		const after = await probeSandboxHost(rig.qa);
		expect(after?.runtimeBuildId).toBe(rig.buildB.runtimeBuildId);
		expect(after?.instanceId).not.toBe(rig.instanceId);
		expect(await waitForPidGone(rig.firstPid, 45_000)).toBe(true);
	}, 180_000);
});
