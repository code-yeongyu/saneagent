import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { writeHostRegistration } from "../../../src/modes/rpc/host-daemon-registration.ts";
import { reservationFile } from "../../../src/modes/rpc/host-reservations.ts";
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

// Claims are best-effort (a failed publication still lets the open proceed), so no claim is never proof of an empty
// generation, and nothing answers for a superseded one: its occupancy is unknown and refuses without force.
it.skipIf(process.platform === "win32")(
	"refuses without force when a superseded generation's occupancy is unknown",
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

		const result = await stopAllHosts({ socket, agentDir: root, timeoutMs: 1_000 });

		expect(result).toMatchObject({ action: "refuse", reason: "sessions_unknown" });
		expect([predecessor, successor].every(({ child }) => child.exitCode === null && child.signalCode === null)).toBe(
			true,
		);
	},
);

// The public socket only reaches the successor: an idle successor must not authorize killing a predecessor that still
// holds sessions (review of #8512). Its claims in reservations/ are what prove it occupied.
it.skipIf(process.platform === "win32")(
	"refuses without force while a superseded generation still claims a session",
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
		const sessionPath = join(root, "held.jsonl");
		await mkdir(paths.reservationsDir, { recursive: true });
		await writeFile(
			reservationFile(paths.reservationsDir, sessionPath),
			JSON.stringify({
				instanceId: "predecessor",
				pid: predecessor.pid,
				processStartTime: predecessor.processStartTime,
				sessionPath,
				attached: false,
			}),
		);

		const result = await stopAllHosts({ socket, agentDir: root, timeoutMs: 1_000 });

		expect(result).toMatchObject({ action: "refuse", reason: "sessions_live" });
		expect([predecessor, successor].every(({ child }) => child.exitCode === null && child.signalCode === null)).toBe(
			true,
		);
	},
);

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
