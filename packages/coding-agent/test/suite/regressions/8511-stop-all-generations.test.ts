import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { stopAllHosts } from "../../../src/modes/rpc/host-stop.ts";
import { readProcessStartTime } from "../../../src/utils/process-identity.ts";

// senpi#8511. `host stop --force` signalled the generation the pointer names and nothing else: on the incident host it
// stopped a fresh successor three times while the 9 GB predecessor beside it kept running. `all` stops every live
// generation of the endpoint and names each one (`stopAllHosts`, `host stop --all`).

let root: string;
const children: ChildProcess[] = [];
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "senpi-8511-stop-all-"));
});
afterEach(async () => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	await rm(root, { recursive: true, force: true });
});

async function liveGeneration(): Promise<{ child: ChildProcess; pid: number; processStartTime: string }> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
	children.push(child);
	await once(child, "spawn");
	const pid = child.pid as number;
	const processStartTime = (await readProcessStartTime(pid, process.platform, 5_000)) as string;
	return { child, pid, processStartTime };
}

it.skipIf(process.platform === "win32")(
	"stops the superseded generation beside the current one and names both",
	async () => {
		const socket = join(root, "rpc.sock");
		const paths = createHostDaemonPaths({ socket, agentDir: root });
		const predecessor = await liveGeneration();
		const successor = await liveGeneration();
		for (const [instanceId, generation, host] of [
			["predecessor", 1, predecessor],
			["successor", 2, successor],
		] as const) {
			await writeHostRegistration(paths, {
				socket,
				instanceId,
				generation,
				record: { pid: host.pid, processStartTime: host.processStartTime },
				launchProfileId: "test",
			});
		}
		const exits = [once(predecessor.child, "exit"), once(successor.child, "exit")];

		const result = await stopAllHosts({ socket, agentDir: root, force: true, timeoutMs: 1_000 });

		expect(result).toEqual({
			action: "stopped_all",
			stopped: [
				{ instanceId: "predecessor", pid: predecessor.pid, current: false },
				{ instanceId: "successor", pid: successor.pid, current: true },
			],
			unproven: [],
		});
		expect((await Promise.all(exits)).map(([, signal]) => signal)).toEqual(["SIGTERM", "SIGTERM"]);
	},
);
