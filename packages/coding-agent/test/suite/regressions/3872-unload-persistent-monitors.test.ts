import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTENSION_RPC_SUBSCRIBED_CHANNEL, type EventBus } from "../../../src/core/event-bus.ts";
import { WAKE_SOURCE_STATE_EVENT } from "../../../src/core/extensions/builtin/monitor-state-event.ts";
import registerTerminalExtension from "../../../src/core/extensions/builtin/terminal/index.ts";
import * as leaseKeeper from "../../../src/core/extensions/builtin/terminal/lease-keeper.ts";
import * as manifestLease from "../../../src/core/extensions/builtin/terminal/manifest-lease.ts";
import { whenRestoreDecided } from "../../../src/core/extensions/builtin/terminal/restore-session.ts";
import { emitSessionShutdownEvent } from "../../../src/core/extensions/runner.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { RpcSessionEntry } from "../../../src/modes/rpc/session-registry-types.ts";
import { type SessionUnloadPort, unloadSession } from "../../../src/modes/rpc/session-unload.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#3872: a host unloads sessions, so a session whose only live work is persistent monitors unloads; the teardown
// persists them and the reopen re-arms them. Work that a reopen does not bring back still refuses the unload.

const harnesses: Harness[] = [];
const restores: Array<() => void> = [];
const buses = new Map<Harness, EventBus>();
afterEach(async () => {
	for (const restore of restores.splice(0)) restore();
	vi.restoreAllMocks();
	buses.clear();
	for (const harness of harnesses.splice(0).reverse()) {
		await harness.session.executeTool("kill_bash", { all: true }).catch(() => undefined);
		harness.cleanup();
	}
});

async function open(sibling?: Harness): Promise<Harness> {
	const file = sibling?.sessionManager.getSessionFile();
	let bus: EventBus | undefined;
	const harness = await createHarness({
		persistSession: true,
		extensionFactories: [
			{ factory: registerTerminalExtension, path: "<builtin:terminal>" },
			{
				factory: (pi) => {
					bus = pi.events;
				},
				path: "<test:bus-probe>",
			},
		],
		...(sibling === undefined || file === undefined
			? {}
			: { siblingOf: sibling, sessionManager: SessionManager.open(file), cwd: sibling.tempDir }),
	});
	harnesses.push(harness);
	if (bus !== undefined) buses.set(harness, bus);
	await harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	await whenRestoreDecided(harness.sessionManager.getSessionId());
	return harness;
}

/** The host's unload port over one loaded session; its teardown is the host's close: `session_shutdown`, then dispose. */
function hostPort(harness: Harness): SessionUnloadPort {
	const entry = {
		state: "open",
		runtime: { session: harness.session },
		sessionPath: harness.sessionManager.getSessionFile(),
	} as unknown as RpcSessionEntry;
	return {
		draining: () => false,
		by: { connectionId: "test-client" },
		lookup: () => entry,
		code: String,
		otherRequests: () => 0,
		otherRequestsSettled: async () => {},
		pendingPrompts: () => [],
		otherAttachments: () => 0,
		openChildSessions: () => [],
		tearDown: async () => {
			await emitSessionShutdownEvent(harness.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
			harness.session.dispose();
			await harness.session.whenToolChildClosed();
			return true;
		},
	};
}

/** The `terminal-monitors` wake state the terminal replays to an RPC client that subscribes now. */
function replayedMonitorWake(harness: Harness): { activeCount?: number; restorableCount?: number } | undefined {
	const replies: unknown[] = [];
	buses.get(harness)?.emit(EXTENSION_RPC_SUBSCRIBED_CHANNEL, (event: { name: string; data: unknown }) => {
		if (event.name === WAKE_SOURCE_STATE_EVENT) replies.push(event.data);
	});
	return replies.find(
		(data): data is { activeCount?: number; restorableCount?: number } =>
			typeof data === "object" && data !== null && "source" in data && data.source === "terminal-monitors",
	);
}

async function unload(harness: Harness) {
	const response = await unloadSession(hostPort(harness), { type: "unload_session", sessionId: "loaded" });
	return response.command === "unload_session" && response.success ? response.data : undefined;
}

async function arm(harness: Harness, input: { description: string; persistent?: true; timeout_ms?: number }) {
	const command = "while true; do echo tick; sleep 30; done";
	const watch = await harness.session.executeTool("monitor", { command, ...input });
	expect(watch.isError).toBeFalsy();
	const details = watch.details;
	if (typeof details !== "object" || details === null || !("bash_id" in details)) throw new Error("no bash_id");
	return String(details.bash_id);
}

const armPersistent = (harness: Harness) => arm(harness, { description: "release watch", persistent: true });
const armDeadline = (harness: Harness) => arm(harness, { description: "deploy wait", timeout_ms: 600_000 });

/** A regular file where the terminal dir was: every later manifest write fails (ENOTDIR on POSIX, as root too). */
function breakManifestWrites(harness: Harness): void {
	const dir = join(harness.sessionManager.getSessionDir(), "extensions", "terminal");
	renameSync(dir, `${dir}.aside`);
	writeFileSync(dir, "");
	restores.push(() => {
		rmSync(dir, { force: true });
		renameSync(`${dir}.aside`, dir);
	});
}

describe("senpi#3872: unload_session with persistent monitors", () => {
	it("unloads a session whose only live work is a persistent monitor, and the reopen re-arms it", async () => {
		const first = await open();
		await armPersistent(first);
		expect(replayedMonitorWake(first)).toMatchObject({ activeCount: 1, restorableCount: 1 });

		expect(await unload(first)).toMatchObject({ outcome: "unloaded" });

		const second = await open(first);
		expect(second.session.activeWakeSources).toContain("terminal-monitors");
		const killed = await second.session.executeTool("kill_bash", { all: true });
		expect(killed.content).toEqual([{ type: "text", text: "Killed 1 session(s)." }]);
	});

	// POSIX only: the broken manifest write relies on ENOTDIR, and win32 cannot move a directory a live PTY holds open.
	it.skipIf(process.platform === "win32").each([
		["a non-persistent monitor", armDeadline],
		[
			"a persistent monitor beside a non-persistent one",
			async (h: Harness) => {
				await armPersistent(h);
				await armDeadline(h);
			},
		],
		[
			"a persistent monitor whose manifest lease a live foreign process holds",
			async (h: Harness) => {
				vi.spyOn(manifestLease, "acquireTerminalLease").mockResolvedValue({
					acquired: false,
					holder: { pid: process.pid + 1, startedAtMs: 0 },
				});
				vi.spyOn(leaseKeeper, "createLeaseKeeper").mockReturnValue({
					state: "waiting",
					start: () => {},
					stop: () => {},
					settled: () => Promise.resolve(),
				});
				await armPersistent(h);
			},
		],
		[
			"a persistent monitor whose manifest write failed",
			async (h: Harness) => {
				await armPersistent(h);
				breakManifestWrites(h);
				const failedWrite = await armDeadline(h);
				await h.session.executeTool("kill_bash", { bash_id: failedWrite });
			},
		],
	])("refuses %s: a reopen would not bring that work back", async (_case, setup) => {
		const first = await open();
		await setup(first);
		const replayed = replayedMonitorWake(first);
		expect(replayed?.restorableCount ?? 0).toBeLessThan(replayed?.activeCount ?? 0);

		expect(await unload(first)).toMatchObject({
			outcome: "refused",
			reason: "extension_work",
			detail: "work published by terminal-monitors",
		});
	});
});
