import type { ChildProcess } from "node:child_process";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { drainOnPublicSocketLoss, SupervisorDrain } from "../../../src/modes/rpc/host-lifecycle-drain.ts";
import { HANDOFF_GRACE_MS_ENV, HANDOFF_RETIRE_MS_ENV } from "../../../src/modes/rpc/host-lifecycle-policy.ts";
import { SUPERSESSION_POLL_MS } from "../../../src/modes/rpc/host-supersession.ts";
import { statSocketIdentity } from "../../../src/modes/rpc/socket-ownership.ts";

// senpi#8511. A draining generation only ever asked its child to drain again: a handoff predecessor under a stalled
// child, and a supervisor that lost its public socket, ran beside their successor for hours (21 h measured) holding
// every session they had. Past the retirement deadline the supervisor now retires itself through its ordinary
// shutdown, so at most one generation is left serving the socket.

const dirs: string[] = [];
const servers: Server[] = [];
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	process.env[HANDOFF_GRACE_MS_ENV] = "60000";
	process.env[HANDOFF_RETIRE_MS_ENV] = "180000";
});
afterEach(async () => {
	vi.useRealTimers();
	delete process.env[HANDOFF_GRACE_MS_ENV];
	delete process.env[HANDOFF_RETIRE_MS_ENV];
	for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A child that never finishes its drain: the stalled host of the incident. */
function stalledChild(): ChildProcess {
	return { pid: undefined, exitCode: null, signalCode: null } as unknown as ChildProcess;
}

function drainRetiringInto(retired: number[], child: ChildProcess = stalledChild()): SupervisorDrain {
	return new SupervisorDrain(
		child,
		() => false,
		undefined,
		undefined,
		undefined,
		undefined,
		(drainingForMs) => retired.push(drainingForMs),
	);
}

it("retires a handoff predecessor whose child is still draining at the retirement deadline", async () => {
	const retired: number[] = [];
	const drain = drainRetiringInto(retired);

	drain.drain();
	await vi.advanceTimersByTimeAsync(179_999);
	expect(retired).toEqual([]);
	await vi.advanceTimersByTimeAsync(1);
	expect(retired).toEqual([180_000]);
	await vi.advanceTimersByTimeAsync(600_000);
	expect(retired).toEqual([180_000]);
	drain.stop();
});

it("retires nothing once the drained child exited on its own", async () => {
	const retired: number[] = [];
	const child = { pid: undefined, exitCode: null, signalCode: null } as { exitCode: number | null };
	const drain = drainRetiringInto(retired, child as unknown as ChildProcess);

	drain.drain();
	child.exitCode = 0;
	await vi.advanceTimersByTimeAsync(600_000);

	expect(retired).toEqual([]);
});

it("retires a supervisor that observed another generation take its public socket", async () => {
	const dir = await mkdtemp(join(tmpdir(), "senpi-8511-"));
	dirs.push(dir);
	const publicSocket = join(dir, "rpc.sock");
	const successorSocket = join(dir, "rpc.sock.next-1");
	servers.push(await listenAt(publicSocket), await listenAt(successorSocket));
	const identity = await statSocketIdentity(publicSocket);
	const retired: number[] = [];
	const drain = drainRetiringInto(retired);
	let replaced = false;
	const stop = drainOnPublicSocketLoss(
		publicSocket,
		identity,
		() => drain.active,
		drain,
		() => {
			replaced = true;
		},
	);

	// The handoff successor's rename over the public name; the predecessor is never signalled.
	await rename(successorSocket, publicSocket);
	await vi.advanceTimersByTimeAsync(SUPERSESSION_POLL_MS);
	await vi.waitUntil(() => drain.active, { timeout: 5_000 });
	expect(replaced).toBe(true);

	await vi.advanceTimersByTimeAsync(180_000);
	expect(retired).toEqual([180_000]);
	stop();
	drain.stop();
});

function listenAt(path: string): Promise<Server> {
	const server = createServer();
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => resolve(server));
	});
}
