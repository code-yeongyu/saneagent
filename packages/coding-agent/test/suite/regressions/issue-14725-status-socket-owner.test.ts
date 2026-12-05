import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { readHostStatus } from "../../../src/modes/rpc/host-status.ts";
import type { SocketHolders } from "../../../src/modes/rpc/socket-ownership.ts";

// oh-my-openagent#14725: `host status` reported the pid of a days-old generation the pointer still named, while a
// different live process held the socket and reset every connection. The pid must be the socket's owner.
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function endpoint() {
	const root = await mkdtemp(join(tmpdir(), "status-owner-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const socket = join(root, "rpc.sock");
	// The field shape: the listener accepts, then closes every connection and never answers get_protocol_info.
	const server: Server = createServer((client) => client.destroy());
	await new Promise<void>((resolve) => server.listen(socket, resolve));
	cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const paths = createHostDaemonPaths({ socket, agentDir });
	const register = async (instanceId: string, pid: number) => {
		const dir = join(paths.generationsDir, instanceId);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const record = { pid, processStartTime: null, instance_id: instanceId, socket };
		await writeFile(join(dir, "host.pid"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
	};
	const point = (instanceId: string) =>
		writeFile(
			paths.pointerFile,
			`${JSON.stringify({ layout: 2, instance_id: instanceId, generation_dir: `generations/${instanceId}` })}\n`,
			{ mode: 0o600 },
		);
	return { socket, agentDir, register, point };
}

async function liveProcess(): Promise<number> {
	const child: ChildProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
	await once(child, "spawn");
	cleanups.push(async () => {
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
	});
	if (child.pid === undefined) throw new Error("no pid");
	return child.pid;
}

describe.skipIf(process.platform === "win32")("host status names the socket's owner (omo#14725)", () => {
	it("reports the live generation that holds the socket, not the one the pointer names", async () => {
		const qa = await endpoint();
		const stale = await liveProcess();
		const owner = await liveProcess();
		await qa.register("stale", stale);
		await qa.register("owner", owner);
		await qa.point("stale");
		const holders: SocketHolders = async () => [owner];

		const status = await readHostStatus({ socket: qa.socket, agentDir: qa.agentDir }, { socketHolders: holders });

		expect(status).toMatchObject({ reachable: false, pid: owner, pid_source: "socket_holder", instanceId: "owner" });
	});

	it("names a holder no registration knows, without borrowing the pointer's identity", async () => {
		const qa = await endpoint();
		const stale = await liveProcess();
		const stranger = await liveProcess();
		await qa.register("stale", stale);
		await qa.point("stale");

		const status = await readHostStatus(
			{ socket: qa.socket, agentDir: qa.agentDir },
			{ socketHolders: async () => [stranger] },
		);

		expect(status).toMatchObject({ pid: stranger, pid_source: "socket_holder", instanceId: null });
	});

	it("falls back to the pointer's generation, marked unproven, when the holders cannot be read", async () => {
		const qa = await endpoint();
		const stale = await liveProcess();
		await qa.register("stale", stale);
		await qa.point("stale");

		const status = await readHostStatus(
			{ socket: qa.socket, agentDir: qa.agentDir },
			{ socketHolders: async () => undefined },
		);

		expect(status).toMatchObject({ pid: stale, pid_source: "pointer", instanceId: "stale" });
	});
});
