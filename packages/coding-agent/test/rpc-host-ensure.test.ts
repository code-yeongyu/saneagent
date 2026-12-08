import childProcess, { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, stat, watch, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { VERSION } from "../src/config.ts";
import { type HostPidFileWriter, readHostRegistration } from "../src/modes/rpc/host-daemon-registration.ts";
import { GENERATION_HANDOFF_CAPABILITY, HostEnsureRefusedError } from "../src/modes/rpc/host-decision.ts";
import { createHostDaemonPaths, defaultHostLaunch, ensureHost } from "../src/modes/rpc/host-ensure.ts";
import { handoffHost } from "../src/modes/rpc/host-handoff.ts";
import {
	readSocketSecret,
	resolveSocketTransportAddress,
	sendSocketHandshake,
	socketSecretPath,
} from "../src/modes/rpc/socket-transport.ts";
import {
	ProcessIdentityUnreadableError,
	processIsLive,
	processMatchesPidFile,
	readProcessStartTime,
	waitForStartTime,
} from "../src/utils/process-identity.ts";
import {
	collectSpawnedHosts,
	killAndWait,
	processesUnder,
	reapCollectedHosts,
	waitForPidGone,
} from "./helpers/spawned-host-reaper.ts";
import { hostSpawnEnv } from "./helpers/rpc-host-spawn-env.ts";

const roots: string[] = [];
const children: ChildProcess[] = [];
const diagnosticCleanups = new Set<() => void>();
const fixture = join(import.meta.dirname, "fixtures", "rpc-host-fixture.mjs");
const incompatibleProtocolFixture = join(import.meta.dirname, "fixtures", "rpc-incompatible-protocol-host.ts");
const readinessDiagnosticFixture = join(import.meta.dirname, "fixtures", "rpc-readiness-diagnostic.mjs");
/** What a host must advertise before any client may attach: protocol capabilities, never a version. */
const CAPABILITIES = "multi_session,extension_events,session_context,session_kind";
/** A host that can drain into a successor generation: the only kind a client may ever hand off from. */
const HANDOFF_CAPABILITIES = `${CAPABILITIES},${GENERATION_HANDOFF_CAPABILITY}`;

afterEach(async () => {
	for (const cleanup of diagnosticCleanups) cleanup();
	const spawned = children.splice(0);
	const pending = roots.splice(0);
	// Most hosts here are spawned by PRODUCTION code: detached, with only a pid handed back, and
	// some cases deliberately leave a registration the teardown cannot act on (an unguarded pidfile,
	// an ensure that cleaned its own state). The sandbox path still names every one of them, and the
	// wait is what keeps the removals below from racing a host that is still writing. The snapshot is
	// taken BEFORE anything is signalled: a supervisor's host child is re-parented out of the tree the
	// moment its supervisor dies, and argv never named it.
	const scope = { children: spawned, roots: pending };
	const collected = collectSpawnedHosts(scope);
	for (const root of pending) await stopManagedRoot(root);
	await reapCollectedHosts(collected, scope);
	for (const root of pending) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 60_000);

describe("ensureHost", () => {
	it("serializes concurrent starts for one socket across agent directories", async () => {
		const qa = await scratch("cross-agent-race");
		const secondAgentDir = join(qa.root, "other-agent");
		let releaseFirst!: () => void;
		let signalFirstLocked!: () => void;
		const firstLocked = new Promise<void>((resolve) => (releaseFirst = resolve));
		const firstAcquired = new Promise<void>((resolve) => (signalFirstLocked = resolve));
		const first = ensureHost({
			agentDir: qa.agentDir,
			socket: qa.socket,
			_test: {
				afterLockAcquired: async () => {
					signalFirstLocked();
					await firstLocked;
				},
				spawn: {
					command: process.execPath,
					args: [fixture, qa.socket, VERSION, CAPABILITIES, "answer"],
				},
			},
		});
		await firstAcquired;
		const second = ensureHost({
			agentDir: secondAgentDir,
			socket: qa.socket,
			_test: {
				spawn: {
					command: process.execPath,
					args: [fixture, qa.socket, VERSION, CAPABILITIES, "answer"],
				},
			},
		});
		releaseFirst();
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(firstResult.reused).toBe(false);
		expect(secondResult).toMatchObject({ socket: qa.socket, reused: true });
	}, 45_000);

	it("waits for a holder whose critical section outlasts the previous ten-second lock budget", async () => {
		const qa = await scratch("long-critical-section");
		const secondAgentDir = join(qa.root, "other-agent");
		let signalFirstLocked!: () => void;
		const firstAcquired = new Promise<void>((resolve) => (signalFirstLocked = resolve));
		const first = ensureHost({
			agentDir: qa.agentDir,
			socket: qa.socket,
			_test: {
				afterLockAcquired: async () => {
					signalFirstLocked();
					// Longer than the old cumulative wait (100 x 100ms): a waiter that still
					// used it gave up with a raw "database is locked" instead of reusing.
					await new Promise<void>((resolve) => setTimeout(resolve, 12_000));
				},
				spawn: {
					command: process.execPath,
					args: [fixture, qa.socket, VERSION, CAPABILITIES, "answer"],
				},
			},
		});
		await firstAcquired;
		const second = ensureHost({
			agentDir: secondAgentDir,
			socket: qa.socket,
			_test: {
				spawn: {
					command: process.execPath,
					args: [fixture, qa.socket, VERSION, CAPABILITIES, "answer"],
				},
			},
		});
		const [firstResult, secondResult] = await Promise.all([first, second]);
		expect(firstResult.reused).toBe(false);
		expect(secondResult).toMatchObject({ socket: qa.socket, reused: true });
	}, 60_000);

	it("starts a missing host and reuses it on the second call", async () => {
		const qa = await scratch("start-reuse");
		const first = await ensureFixtureHost(qa);
		const second = await ensureFixtureHost(qa);
		expect(first).toEqual({
			pid: expect.any(Number),
			socket: qa.socket,
			reused: false,
			release: expect.any(Function),
			// senpi#7818: a start it performed carries its phases; this fixture is an uncoordinated (legacy) launch.
			startup: [{ phase: "public_verified", atMs: expect.any(Number) }],
		});
		expect(second).toEqual({ pid: first.pid, socket: qa.socket, reused: true, release: expect.any(Function) });
		expect((await protocolInfo(qa.socket)).data).toMatchObject({ serverVersion: VERSION });
	});

	it("attaches to a compatible unmanaged host", async () => {
		const qa = await scratch("compatible-unmanaged");
		const child = spawn(process.execPath, [fixture, qa.socket, VERSION, CAPABILITIES, "gated"], {
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		children.push(child);
		await waitForProtocol(child);
		if (child.pid === undefined) throw new Error("fixture did not spawn");
		const result = await ensureFixtureHost(qa);
		expect(result.reused).toBe(true);
		expect(result.pid).toBe(0);
	});

	it("reuses a compatible host whose server version differs from this build", async () => {
		// I2: two builds with different version STRINGS speak the same protocol. Replacing such a
		// host - which is what an exact-version compatibility test did - kills another client's work.
		const qa = await scratch("different-version");
		const running = await startManagedFixture(qa, { serverVersion: "2026.9.16-3" });
		const result = await ensureFixtureHost(qa);
		expect(result).toEqual({ pid: running.pid, socket: qa.socket, reused: true, release: expect.any(Function) });
		expect(await processMatchesPidFile(running.pidFile, readProcessStartTime)).toBe(true);
	}, 15_000);

	it("refuses a host missing session_context instead of starting a second one", async () => {
		const qa = await scratch("missing-capability");
		const running = await startManagedFixture(qa, {
			capabilities: "multi_session,extension_events,session_kind",
		});
		const failure = await ensureFixtureHost(qa).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(HostEnsureRefusedError);
		expect((failure as HostEnsureRefusedError).reason).toBe("capability");
		// The host that owns the socket keeps owning it: no signal, no second host.
		expect(await processMatchesPidFile(running.pidFile, readProcessStartTime)).toBe(true);
	}, 15_000);

	it("refuses to signal a live host whose pidfile another process wrote", async () => {
		// I1: the pidfile says a host is ours only if THIS process wrote it. A foreign writer's host
		// is never signalled while it still owns the endpoint, even when it stopped answering on it.
		const qa = await scratch("foreign-writer");
		const running = await startSilentOwner(qa, "foreign");
		const failure = await ensureFixtureHost(qa).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(HostEnsureRefusedError);
		expect((failure as HostEnsureRefusedError).reason).toBe("foreign_writer");
		expect(await processMatchesPidFile(running.pidFile, readProcessStartTime)).toBe(true);
	}, 20_000);

	it("refuses a pidfile written by a recycled pid that is no longer this process", async () => {
		// The adversarial half of the same rule: the writer pid matches after a reboot recycled it,
		// so only the recorded start time separates "we wrote this" from "somebody else did".
		const qa = await scratch("recycled-writer");
		const running = await startSilentOwner(qa, "recycled-pid");
		const failure = await ensureFixtureHost(qa).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(HostEnsureRefusedError);
		expect((failure as HostEnsureRefusedError).reason).toBe("foreign_writer");
		expect(await processMatchesPidFile(running.pidFile, readProcessStartTime)).toBe(true);
	}, 20_000);

	// A named pipe has no filesystem entry to lose, so win32 keeps refusing (see `publicEntryStands`).
	it.skipIf(process.platform === "win32")(
		"starts a fresh generation beside a foreign generation whose socket entry is gone",
		async () => {
			// #1936: the registered supervisor is alive (draining its last session) but the public path
			// holds no socket entry at all - its entry was replaced and the replacement later exited.
			// Nothing serves the path, so refusing protects nobody and locks every client out until
			// that process happens to exit. The ensure binds a new generation and signals nothing.
			const qa = await scratch("foreign-lost-entry");
			const stranded = await startManagedProcess(qa, { writer: "foreign" });
			const paths = daemonPaths(qa);
			const before = await readHostRegistration(paths);
			if (before === undefined) throw new Error("fixture registration missing");

			const result = await ensureFixtureHost(qa);

			expect(result.reused).toBe(false);
			expect(result.pid).not.toBe(stranded.pid);
			// Never signalled: the stranded generation is still alive after the ensure.
			expect(await processMatchesPidFile(stranded.pidFile, readProcessStartTime)).toBe(true);
			const after = await readHostRegistration(paths);
			expect(after).toMatchObject({ generation: 1, record: { pid: result.pid } });
			expect(after?.instanceId).not.toBe(before.instanceId);
			// Its directory stays, so `host status` keeps listing the generation while it drains.
			await expect(access(join(paths.generationsDir, before.instanceId))).resolves.toBeUndefined();
			expect((await protocolInfo(qa.socket)).data).toMatchObject({ serverVersion: VERSION });
		},
		20_000,
	);

	it.skipIf(process.platform === "win32")(
		"starts a fresh generation beside a foreign generation whose socket entry nobody serves",
		async () => {
			// The other shape of #1936: the entry is still THERE, but no process listens behind it - a
			// predecessor that died without unlinking, or a successor whose rename never landed. The
			// registered process is alive and holds only its private bind. A connection is refused, so
			// the path is as free as a missing one, and the ensure must not stay locked out on it.
			const qa = await scratch("foreign-stale-entry");
			const stranded = await startManagedProcess(qa, { writer: "foreign" });
			await leaveStaleEntry(qa.socket);
			const paths = daemonPaths(qa);
			const before = await readHostRegistration(paths);
			if (before === undefined) throw new Error("fixture registration missing");

			const result = await ensureFixtureHost(qa);

			expect(result.reused).toBe(false);
			expect(result.pid).not.toBe(stranded.pid);
			expect(await processMatchesPidFile(stranded.pidFile, readProcessStartTime)).toBe(true);
			expect(await readHostRegistration(paths)).toMatchObject({ generation: 1, record: { pid: result.pid } });
			await expect(access(join(paths.generationsDir, before.instanceId))).resolves.toBeUndefined();
			expect((await protocolInfo(qa.socket)).data).toMatchObject({ serverVersion: VERSION });
		},
		20_000,
	);

	it.skipIf(process.platform === "win32")(
		"refuses an unregistered listener that accepts but never answers, and leaves it alone",
		async () => {
			// A process nobody registered holds the public path and never answers get_protocol_info.
			// Starting a host there can only fail its bind ("address already in use") and exit 1 with
			// no reason a caller can act on; the ensure refuses with a typed reason instead.
			const qa = await scratch("unregistered-listener");
			const listener = await startUnregisteredListener(qa.socket);

			const failure = await ensureFixtureHost(qa).catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(HostEnsureRefusedError);
			const refused = failure as HostEnsureRefusedError;
			expect(refused.reason).toBe("endpoint_occupied");
			// oh-my-openagent#14251: the refusal names the process in the way and what to do about it.
			expect(refused.detail).toContain(`held by pid ${listener.pid}`);
			expect(refused.detail).toContain(process.execPath);
			expect(refused.detail).toMatch(/running for \d+[smhd]/);
			expect(refused.detail).toContain(`end pid ${listener.pid}`);
			expect(processIsLive(listener.pid ?? 0)).toBe(true);
			await expect(access(qa.socket)).resolves.toBeUndefined();
			expect(await readHostRegistration(daemonPaths(qa))).toBeUndefined();
		},
		20_000,
	);

	it.skipIf(process.platform === "win32")(
		"uses an unregistered host that answers inside the probe bound, never refusing or removing it",
		async () => {
			// Duty check 1: slow but alive. The probe waits; the host answers once the test lets it.
			const qa = await scratch("slow-inside-bound");
			const slow = await startGatedListener(qa.socket);
			const ensured = ensureHost({
				agentDir: qa.agentDir,
				socket: qa.socket,
				_test: { existingHostProbeTimeoutMs: 15_000, launch: refuseToSpawn },
			});
			await slow.probed;
			slow.release();

			const result = await ensured;
			result.release();

			expect(result.reused).toBe(true);
			expect(processIsLive(slow.child.pid ?? 0)).toBe(true);
			await expect(access(qa.socket)).resolves.toBeUndefined();
		},
		20_000,
	);

	it.skipIf(process.platform === "win32")(
		"refuses an unregistered host that answers only after the probe bound, and leaves it alone",
		async () => {
			// Duty check 1, the other side: the answer comes after the probe gave up, so nothing
			// identified the listener; it still accepts, so it is refused and kept.
			const qa = await scratch("slow-past-bound");
			const slow = await startGatedListener(qa.socket);
			const ensured = ensureHost({
				agentDir: qa.agentDir,
				socket: qa.socket,
				_test: { existingHostProbeTimeoutMs: 200, launch: refuseToSpawn },
			}).catch((error: unknown) => error);
			await slow.probed;

			const failure = await ensured;
			slow.release();

			expect(failure).toBeInstanceOf(HostEnsureRefusedError);
			expect((failure as HostEnsureRefusedError).reason).toBe("endpoint_occupied");
			expect(processIsLive(slow.child.pid ?? 0)).toBe(true);
			await expect(access(qa.socket)).resolves.toBeUndefined();
		},
		20_000,
	);

	it("cleans a stale dead pidfile and starts fresh", async () => {
		const qa = await scratch("stale-pidfile");
		const paths = daemonPaths(qa);
		await writeRegistration(qa, { pid: 999_999_999, processStartTime: "dead" });
		await writeFile(paths.settingsFile, "stale");
		const result = await ensureFixtureHost(qa);
		expect(result.reused).toBe(false);
		expect(result.pid).not.toBe(999_999_999);
		expect(JSON.parse(await readFile(paths.settingsFile, "utf8"))).toMatchObject({ socket: qa.socket });
	});

	it("escalates to SIGKILL when our own dead host ignores SIGTERM", async () => {
		const qa = await scratch("sigkill");
		const writerStartTime = "2026-10-08T12:00:00.000Z";
		const old = await startManagedProcess(qa, {
			writer: "self",
			ignoreTerm: true,
			selfWriterStartTime: writerStartTime,
		});
		expect((await readHostRegistration(daemonPaths(qa)))?.writer).toEqual({
			pid: process.pid,
			startTime: writerStartTime,
		});
		const readStagedStartTime = async (pid: number): Promise<string | undefined> => {
			if (pid === process.pid) return writerStartTime;
			return processIsLive(pid) ? readProcessStartTime(pid) : undefined;
		};
		const startedAt = Date.now();
		const result = await ensureFixtureHost(qa, { stopTimeoutMs: 200, readProcessStartTime: readStagedStartTime });
		expect(result.pid).not.toBe(old.pid);
		expect(Date.now() - startedAt).toBeLessThan(8_000);
		await expectGone(old.pidFile);
	}, 15_000);

	// win32 reaches a host through a named pipe derived from a secret file, so a stand-in listener
	// there would test the fixture's own derivation rather than this decision. The rule is
	// platform-independent; the POSIX shards prove it.
	it.skipIf(process.platform === "win32")(
		"never signals a host whose socket still accepts connections",
		async () => {
			// A daemon serving many sessions can miss the probe budget while its event loop is busy.
			// Ending it would destroy every live session to replace a host that was never broken.
			const qa = await scratch("busy-socket");
			const busy = await startBusySocketHost(qa, "self");

			await expect(ensureFixtureHost(qa, { stopTimeoutMs: 200 })).rejects.toThrow(/host_busy|accepts connections/);

			expect(processIsLive(busy.pid)).toBe(true);
		},
		30_000,
	);

	it("fails within the readiness budget and includes stderr diagnostics", async () => {
		const qa = await scratch("readiness-failure");
		await expect(
			ensureFixtureHost(qa, {
				readinessTimeoutMs: 300,
				spawn: {
					command: process.execPath,
					args: [readinessDiagnosticFixture, qa.root],
				},
			}),
		).rejects.toThrow(
			/RPC host startup timed out: phase=public_verified; limit=overall;.*fixture readiness diagnostic/s,
		);
		await expect(access(daemonPaths(qa).pointerFile)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(access(qa.socket)).rejects.toMatchObject({ code: "ENOENT" });
	}, 10_000);

	it("keeps the readiness diagnostic and cleans up when the identity probe fails during teardown", async () => {
		const qa = await scratch("readiness-failure-probe-error");
		// Startup succeeds (the pidfile gets a real identity); the probe starts failing only
		// once teardown begins - the exact shape of the Windows CI failure.
		let registered = false;
		await expect(
			ensureFixtureHost(qa, {
				readinessTimeoutMs: 300,
				beforePidFileWrite: async () => {
					registered = true;
				},
				readProcessStartTime: (pid) =>
					registered
						? Promise.reject(new Error("Command failed: powershell.exe -NoProfile"))
						: readProcessStartTime(pid),
				spawn: {
					command: process.execPath,
					args: [readinessDiagnosticFixture, qa.root],
				},
			}),
		).rejects.toThrow(
			/RPC host startup timed out: phase=public_verified; limit=overall;.*fixture readiness diagnostic/s,
		);
		await expect(access(daemonPaths(qa).pointerFile)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(access(qa.socket)).rejects.toMatchObject({ code: "ENOENT" });
	}, 10_000);

	it("reports the readiness diagnostic even when teardown cannot confirm the host died", async () => {
		const qa = await scratch("readiness-failure-stop-stuck");
		// After registration the probe keeps reporting the recorded identity even once the
		// host is dead, so any pidfile-based wait would never observe "gone". The readiness
		// diagnostic must still be the error the caller sees.
		let pinned: string | undefined;
		await expect(
			ensureFixtureHost(qa, {
				readinessTimeoutMs: 300,
				stopTimeoutMs: 50,
				beforePidFileWrite: async () => {
					pinned = "pinned";
				},
				readProcessStartTime: async (pid) =>
					pinned ? ((await readProcessStartTime(pid)) ?? pinned) : readProcessStartTime(pid),
				spawn: {
					command: process.execPath,
					args: [readinessDiagnosticFixture, qa.root],
				},
			}),
		).rejects.toThrow(
			/RPC host startup timed out: phase=public_verified; limit=overall;.*fixture readiness diagnostic/s,
		);
		await expect(access(daemonPaths(qa).pointerFile)).rejects.toMatchObject({ code: "ENOENT" });
	}, 10_000);

	it("serializes concurrent starts even when the identity probe fails transiently on a live pid", async () => {
		// The Windows CI variant: Get-CimInstance exits non-zero under load for a process that is
		// very much alive. Observation failure must read as UNKNOWN (retry), never as "gone" or
		// as an error that escapes ensureHost.
		const qa = await scratch("race-flaky");
		const secondAgentDir = join(qa.root, "other-agent");
		let failuresLeft = 3;
		const flakyProbe = async (pid: number): Promise<string | undefined> => {
			if (failuresLeft > 0) {
				failuresLeft -= 1;
				throw new Error(
					`Command failed: powershell.exe -NoProfile Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
				);
			}
			return readProcessStartTime(pid);
		};
		let releaseFirst!: () => void;
		let signalFirstLocked!: () => void;
		const firstLocked = new Promise<void>((resolve) => (releaseFirst = resolve));
		const firstAcquired = new Promise<void>((resolve) => (signalFirstLocked = resolve));
		const spawnFixture = {
			command: process.execPath,
			args: [fixture, qa.socket, VERSION, CAPABILITIES, "answer"],
		};
		const first = ensureHost({
			agentDir: qa.agentDir,
			socket: qa.socket,
			_test: {
				readProcessStartTime: flakyProbe,
				afterLockAcquired: async () => {
					signalFirstLocked();
					await firstLocked;
				},
				spawn: spawnFixture,
			},
		});
		await firstAcquired;
		const second = ensureHost({
			agentDir: secondAgentDir,
			socket: qa.socket,
			_test: { readProcessStartTime: flakyProbe, spawn: spawnFixture },
		});
		releaseFirst();
		const [a, b] = await Promise.all([first, second]);
		expect(a.reused).toBe(false);
		expect(a.pid).toBeGreaterThan(0);
		expect(b).toMatchObject({ socket: qa.socket, reused: true });
		// The flaky probe was exercised to exhaustion and never escaped as an error.
		expect(failuresLeft).toBe(0);
	}, 20_000);

	it("registers a live host whose identity stays unreadable instead of tearing it down", async () => {
		// The Windows CI variant that survived the retry work: every Get-CimInstance attempt is
		// starved, so the spawned host never yields an identity. The host itself is healthy and
		// answering, so it must be registered without an ownership guard rather than killed.
		const qa = await scratch("unreadable-identity");
		const host = await ensureFixtureHost(qa, { readProcessStartTime: async () => undefined });
		expect(host).toMatchObject({ socket: qa.socket, reused: false });
		expect((await readHostRegistration(daemonPaths(qa)))?.record).toEqual({ pid: host.pid, processStartTime: null });
		const second = await ensureFixtureHost(qa);
		expect(second).toMatchObject({ socket: qa.socket, reused: true });
	}, 20_000);

	it("starts fresh when an unguarded pidfile's host no longer answers", async () => {
		// A pidfile written without an identity guard can never authorize a kill, so a later
		// ensure must start a new host instead of failing on the unreadable identity.
		const qa = await scratch("unguarded-pidfile");
		const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
		children.push(live);
		await writeRegistration(qa, { pid: live.pid ?? 0, processStartTime: null });
		const host = await ensureFixtureHost(qa);
		expect(host.reused).toBe(false);
		expect(host.pid).not.toBe(live.pid);
	}, 20_000);

	it("treats a failing probe against a dead pid as gone and starts a fresh host", async () => {
		const qa = await scratch("dead-probe");
		// A real process that has already exited: liveness is genuinely false.
		const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
		children.push(dead);
		await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
		await writeRegistration(qa, { pid: dead.pid ?? 0, processStartTime: "stale" });
		let probeCalls = 0;
		const host = await ensureFixtureHost(qa, {
			readProcessStartTime: async (pid) => {
				probeCalls += 1;
				if (pid === dead.pid) throw new Error("Command failed: powershell.exe -NoProfile");
				return readProcessStartTime(pid);
			},
		});
		expect(host.reused).toBe(false);
		expect(host.pid).not.toBe(dead.pid);
		expect(probeCalls).toBeGreaterThan(0);
	}, 20_000);

	it("fails fast when the spawned host exits before readiness", async () => {
		// The readiness deadline is far beyond the test budget, so settling at all proves the child's
		// exit ended the wait; the exit-code message proves it was not the readiness timeout.
		const qa = await scratch("early-exit");
		await expect(
			ensureFixtureHost(qa, {
				readinessTimeoutMs: 600_000,
				spawn: { command: process.execPath, args: ["-e", "process.exit(7)"] },
			}),
		).rejects.toThrow(/exited with code 7 before answering get_protocol_info/);
	}, 30_000);

	it("reports an incompatible protocol answer instead of a readiness timeout", async () => {
		const qa = await scratch("incompatible-answer");
		await expect(
			ensureFixtureHost(qa, {
				readinessTimeoutMs: 10_000,
				spawn: {
					command: process.execPath,
					args: ["--import", "tsx", incompatibleProtocolFixture, qa.socket],
				},
			}),
		).rejects.toThrow(/incompatible|0\\.0\\.0-wrong/);
	}, 30_000);
});

/**
 * Identity of the endpoint the host is serving, used to prove a REUSE did not quietly
 * re-create it. On a filesystem socket that is the inode; on win32 the endpoint is a named
 * pipe, which `stat` cannot resolve at all, so there is nothing to compare - the reuse is
 * still proven there by `reused: true` and by the pidfile still naming the same process.
 */
async function socketIdentity(socketPath: string): Promise<{ ino: number } | undefined> {
	if (process.platform === "win32") return undefined;
	const info = await stat(socketPath);
	return { ino: info.ino };
}

describe("generation handoff", () => {
	it("never hands off by default, even to an older host that can drain", async () => {
		// The default upgrade policy is `never`: finding an older, drainable host is not a reason to
		// replace it. Only a caller that explicitly asks for an upgrade may start a second generation.
		const qa = await scratch("default-never");
		const running = await startManagedFixture(qa, {
			capabilities: HANDOFF_CAPABILITIES,
			identity: fixtureIdentity({ engineOrdinal: [2026, 1, 1, 0, 0] }),
		});
		const before = await socketIdentity(qa.socket);

		const result = await ensureHost({
			agentDir: qa.agentDir,
			socket: qa.socket,
			hostArgs: ["--provider", "mock"],
			_test: { launch: refuseToSpawn },
		});

		expect(result).toEqual({ pid: running.pid, socket: qa.socket, reused: true, release: expect.any(Function) });
		if (before) expect(await socketIdentity(qa.socket)).toMatchObject({ ino: before.ino });
		expect(await processMatchesPidFile(running.pidFile, readProcessStartTime)).toBe(true);
	}, 20_000);

	it("spawns nothing when the running generation is newer than this build", async () => {
		// d2: an older client that arrives after a handoff attaches to the newer generation. A handoff
		// is monotonic - it only ever moves forward - so this client must not start a third generation.
		const qa = await scratch("older-client");
		const running = await startManagedFixture(qa, {
			capabilities: HANDOFF_CAPABILITIES,
			identity: fixtureIdentity({ engineOrdinal: [9999, 1, 1, 0, 0] }),
		});
		const before = await socketIdentity(qa.socket);

		const result = await ensureHost({
			agentDir: qa.agentDir,
			socket: qa.socket,
			upgrade: "if-engine-differs",
			_test: { launch: refuseToSpawn },
		});

		expect(result).toEqual({ pid: running.pid, socket: qa.socket, reused: true, release: expect.any(Function) });
		if (before) expect(await socketIdentity(qa.socket)).toMatchObject({ ino: before.ino });
	}, 20_000);

	it("refuses to hand off from a legacy host that cannot drain", async () => {
		// b4: a host from before the drain handler has no SIGUSR1 handler at all, so signalling it would
		// KILL it. It is neither renamed nor signalled - it keeps owning the socket it is serving.
		const qa = await scratch("legacy-host");
		const running = await startManagedFixture(qa, {
			identity: fixtureIdentity({ engineOrdinal: [2026, 1, 1, 0, 0] }),
		});
		const before = await socketIdentity(qa.socket);

		const decision = await handoffHost({
			socket: qa.socket,
			agentDir: qa.agentDir,
			_test: { launch: refuseToSpawn },
		});

		// Both platforms refuse and neither touches the running host; they differ in WHY. On win32 the
		// refusal is decided before the host is even probed - a named pipe can be neither renamed nor
		// drained - so the reason is the platform's, not the legacy host's.
		expect(decision).toMatchObject({
			action: "refuse",
			reason: process.platform === "win32" ? "upgrade_unsupported" : "handoff_unsupported",
			upgradeable: false,
		});
		if (before) expect(await socketIdentity(qa.socket)).toMatchObject({ ino: before.ino });
		expect(await processMatchesPidFile(running.pidFile, readProcessStartTime)).toBe(true);
	}, 20_000);

	it("refuses an upgrade on win32, where a pipe can neither be renamed nor drained", async () => {
		const qa = await scratch("win32-refuse");
		await startManagedFixture(qa, { capabilities: HANDOFF_CAPABILITIES, identity: fixtureIdentity({}) });

		const decision = await handoffHost({
			socket: qa.socket,
			agentDir: qa.agentDir,
			_test: { launch: refuseToSpawn, platform: "win32" },
		});

		expect(decision).toMatchObject({ action: "refuse", reason: "upgrade_unsupported" });
	}, 20_000);

	it("leaves a daemon on another socket running when this agent directory ensures a second one", async () => {
		// b2: today's daemon directory holds ONE pidfile per agent directory, so an ensure for a
		// different socket read the running daemon's record as its own and stopped it. A record that
		// names another endpoint is not this ensure's host, whoever wrote it.
		const qa = await scratch("other-socket");
		const running = await startManagedFixture(qa);
		const otherSocket = join(qa.root, "other.sock");

		const second = await ensureHost({
			agentDir: qa.agentDir,
			socket: otherSocket,
			_test: {
				spawn: { command: process.execPath, args: [fixture, otherSocket, VERSION, CAPABILITIES, "answer"] },
			},
		});

		expect(second.reused).toBe(false);
		expect(second.pid).not.toBe(running.pid);
		expect(await processMatchesPidFile(running.pidFile, readProcessStartTime)).toBe(true);
	}, 20_000);
});

// The fixture serves a filesystem socket and is reaped through `pgrep`; win32 has neither.
describe.skipIf(process.platform === "win32")("protocol fixture self-termination", () => {
	it("exits when the socket it serves disappears", async () => {
		// Most fixture hosts are spawned DETACHED by production code, so a case that leaves an
		// unusable registration behind has no handle to stop them with. Their sandbox going away is
		// the signal that nothing needs them any more.
		const qa = await scratch("fixture-socket-gone");
		const host = await spawnFixture(qa);

		await rm(qa.socket, { force: true });

		expect(await waitForPidGone(host, 15_000)).toBe(true);
	}, 30_000);

	it.each(["native", "simulated subreaper"])(
		"exits when the process that started it is gone (%s)",
		async (reparent) => {
			// A SIGKILLed test runner cannot run any teardown at all; the fixture notices that it has
			// been reparented and leaves on its own.
			const qa = await scratch("fixture-orphan");
			// #4761: Darwin reparents to pid 1. Model a non-1 reparent using IPC disconnect as the
			// parent's death signal, without replacing the fixture's watchdog or termination logic.
			const simulatedSubreaper = reparent === "simulated subreaper";
			const preload =
				"let parentPid = process.ppid;" +
				"Object.defineProperty(process, 'ppid', { get: () => parentPid });" +
				"process.once('disconnect', () => { parentPid = process.pid; });";
			const launcher = spawn(
				process.execPath,
				[
					"-e",
					"const { spawn } = require('node:child_process');" +
						"const child = spawn(process.execPath, process.argv.slice(1), " +
						`{ detached: true, stdio: ['pipe', 'inherit', 'inherit'${simulatedSubreaper ? ", 'ipc'" : ""}] });` +
						"child.stdin.end('go\\n');" +
						"child.once('error', error => { throw error; });" +
						"child.once('exit', (code, signal) => {" +
						"if (signal) process.kill(process.pid, signal); else process.exit(code);" +
						"});" +
						"child.unref();" +
						"setInterval(() => {}, 1000);",
					"--",
					...(simulatedSubreaper ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : []),
					fixture,
					qa.socket,
					VERSION,
					CAPABILITIES,
					"gated",
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			children.push(launcher);
			await waitForProtocol(launcher);
			const host = processesUnder(qa.root).find((pid) => pid !== launcher.pid);
			expect(host).toBeGreaterThan(0);

			// The fixture inherits the launcher's stdout. `close` waits for that last writer, even
			// after the launcher exits, so subscribe before killing and await the fixture's exit.
			const exited = once(launcher, "close", { signal: AbortSignal.timeout(15_000) });
			await killAndWait(launcher);
			await exited;

			expect(await waitForPidGone(host ?? 0, 15_000)).toBe(true);
		},
		30_000,
	);
});

describe("defaultHostLaunch", () => {
	it("re-enters through the internal supervisor route in compiled binaries", () => {
		expect(defaultHostLaunch(["--socket", "/tmp/qa.sock", "--provider", "mock"], true)).toEqual({
			command: process.execPath,
			args: ["--internal-rpc-host-supervisor", "--socket", "/tmp/qa.sock", "--provider", "mock"],
		});
	});

	it("forwards a generation bind and its replace guard to the supervisor", () => {
		expect(
			defaultHostLaunch(["--socket", "/tmp/qa.sock", "--bind", "/tmp/qa.sock.next-1", "--replace", "16:42"], true),
		).toEqual({
			command: process.execPath,
			args: [
				"--internal-rpc-host-supervisor",
				"--socket",
				"/tmp/qa.sock",
				"--bind",
				"/tmp/qa.sock.next-1",
				"--replace",
				"16:42",
			],
		});
	});

	it("takes the CLI route when bundled, instead of spawning an emitted chunk", () => {
		// Bundled, the neighbour named host-lifecycle is a bundler chunk rather than the
		// standalone program the unbundled tree ships: run directly it returns without ever
		// listening, so ensure reported "exited with code 0 before answering
		// get_protocol_info" with an empty stderr log. An undefined sibling is that layout.
		const launch = defaultHostLaunch(["--socket", "/tmp/qa.sock", "--provider", "mock"], false, null, null);
		expect(launch.command).toBe(process.execPath);
		expect(launch.args).toContain("--internal-rpc-host-supervisor");
		expect(launch.args.some((arg) => arg.endsWith("host-lifecycle.js"))).toBe(false);
		expect(launch.args.slice(-4)).toEqual(["--socket", "/tmp/qa.sock", "--provider", "mock"]);
	});

	it("starts the bundle's own supervisor program instead of the whole CLI when it exists (senpi#3743)", () => {
		const supervisor = "/opt/senpi/dist/bundle/host-supervisor.js";
		const launch = defaultHostLaunch(["--socket", "/tmp/qa.sock", "--provider", "mock"], false, null, supervisor);
		expect(launch.command).toBe(process.execPath);
		expect(launch.args.slice(process.execArgv.length)).toEqual([
			supervisor,
			"--internal-rpc-host-supervisor",
			"--socket",
			"/tmp/qa.sock",
			"--provider",
			"mock",
		]);
	});

	it("re-enters through the host-lifecycle script outside compiled binaries", () => {
		const launch = defaultHostLaunch(["--socket", "/tmp/qa.sock", "--provider", "mock"], false);
		expect(launch.command).toBe(process.execPath);
		const args = launch.args.slice(process.execArgv.length);
		expect(args[0]).toMatch(/host-lifecycle\.(ts|js)$/);
		expect(args.slice(1)).toEqual(["--socket", "/tmp/qa.sock", "--provider", "mock"]);
	});
});

/** Every spawn seam a case that must NOT start a generation passes; firing it fails that case. */
const refuseToSpawn = (): never => {
	throw new Error("a host was spawned when none should have been");
};

/** A `get_protocol_info` identity for a fixture host, defaulting to a build older than this tree. */
function fixtureIdentity(overrides: {
	engineOrdinal?: readonly number[];
	instanceId?: string;
	generation?: number;
}): Record<string, unknown> {
	const engineOrdinal = overrides.engineOrdinal ?? [2026, 1, 1, 0, 0];
	return {
		instanceId: overrides.instanceId ?? "fixture-instance",
		generation: overrides.generation ?? 0,
		engineVersion: `${engineOrdinal.slice(0, 3).join(".")}`,
		engineOrdinal,
		launch_profile: {
			profile_id: "fixture-profile",
			core: { extensions: [], multi_session: true, session_runtime: "in-process" },
		},
	};
}

type Qa = { root: string; agentDir: string; socket: string };

function daemonPaths(qa: Qa) {
	return createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir });
}

/**
 * A registration in the shape a client reads it back: the pointer names a generation, and the
 * generation record is what carries the pid, its identity guard and the writer that may stop it.
 */
async function writeRegistration(
	qa: Qa,
	record: { pid: number; processStartTime: string | null },
	writer?: HostPidFileWriter,
): Promise<void> {
	const paths = daemonPaths(qa);
	const instanceId = `fixture-${record.pid}`;
	const stamp = writer ?? { pid: process.pid, startTime: (await readFixtureStartTime(process.pid)) ?? null };
	await mkdir(join(paths.generationsDir, instanceId), { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.generationsDir, instanceId, "host.pid"),
		`${JSON.stringify({ ...record, instance_id: instanceId, socket: qa.socket, writer: stamp })}\n`,
		{ mode: 0o600 },
	);
	await writeFile(
		paths.pointerFile,
		`${JSON.stringify({ layout: 2, instance_id: instanceId, generation_dir: `generations/${instanceId}`, writer: stamp })}\n`,
		{ mode: 0o600 },
	);
}
/**
 * Fixture setup reads identities the way production's unhurried fallback does: a loaded Windows runner
 * can make Get-CimInstance outlive the 1 s default, and a killed probe would fail setup, not the case.
 */
function readFixtureStartTime(pid: number): Promise<string | undefined> {
	return readProcessStartTime(pid, process.platform, 15_000);
}
/** Who the pidfile claims wrote it: this process, this process's pid after a reboot recycled it, or the host itself. */
type Writer = "self" | "recycled-pid" | "foreign";
type Managed = { pid: number; pidFile: { pid: number; processStartTime: string } };
type Overrides = {
	readinessTimeoutMs?: number;
	stopTimeoutMs?: number;
	spawn?: { command: string; args: string[] };
	readProcessStartTime?: (pid: number) => Promise<string | undefined>;
	beforePidFileWrite?: () => Promise<void>;
};

async function scratch(label: string): Promise<Qa> {
	const root = await mkdtemp(join(tmpdir(), `senpi-host-ensure-${label}-`));
	roots.push(root);
	return { root, agentDir: join(root, "agent"), socket: join(root, "rpc.sock") };
}

async function waitForDiagnosticMarker(
	root: string,
	signal: AbortSignal,
	watchMarker = (watchSignal: AbortSignal) => watch(root, { signal: watchSignal }),
) {
	const controller = new AbortController();
	const events = watchMarker(AbortSignal.any([signal, controller.signal]));
	// fs/promises.watch is lazy: next() attaches the watcher before the existence check.
	let next = events.next();
	void next.catch(() => {});
	const markerExists = () =>
		access(join(root, "stderr-ready")).then(
			() => true,
			() => false,
		);
	try {
		// The marker may predate watcher attachment; notifications can omit or coalesce names.
		if (await markerExists()) return;
		while (!(await next).done) {
			if (await markerExists()) return;
			next = events.next();
			void next.catch(() => {});
		}
		if (await markerExists()) return;
		throw new Error("diagnostic marker watch ended before stderr-ready appeared");
	} finally {
		controller.abort();
		await events.return?.();
	}
}

// #4708: marker existence must survive missed and coalesced watcher notifications.
describe("diagnostic marker wait", () => {
	it.each(["before-watch", null, "unrelated", "watch-ended"] as const)(
		"settles the marker wait with %s notification",
		async (filename) => {
			const qa = await scratch("marker-notification");
			const controller = new AbortController();
			if (filename === "before-watch") await writeFile(join(qa.root, "stderr-ready"), "");
			const watchMarker = () =>
				(async function* (): AsyncGenerator<{ eventType: "rename"; filename: string | null }, undefined> {
					if (filename === "watch-ended") return undefined;
					if (filename !== "before-watch") {
						// Let the initial existence check and one event re-check observe absence.
						yield { eventType: "rename" as const, filename: "before-marker" };
						await writeFile(join(qa.root, "stderr-ready"), "");
						yield { eventType: "rename" as const, filename };
					}
					throw new Error("marker was missed");
				})();
			try {
				const ready = waitForDiagnosticMarker(qa.root, controller.signal, watchMarker);
				if (filename === "watch-ended") {
					await expect(ready).rejects.toThrow("diagnostic marker watch ended before stderr-ready appeared");
				} else {
					await expect(ready).resolves.toBeUndefined();
				}
			} finally {
				controller.abort();
			}
		},
	);
});

async function ensureFixtureHost(qa: Qa, overrides: Overrides = {}) {
	const controller = new AbortController();
	// Arm before spawn. These cases time protocol readiness, not the runtime's first instruction:
	// under CPU pressure SIGTERM can otherwise arrive before the fixture ever writes its diagnostic.
	// #4708: fixture startup is bounded by the test, not a second wall-clock readiness budget.
	const markerReady =
		overrides.spawn?.args[0] === readinessDiagnosticFixture
			? waitForDiagnosticMarker(qa.root, controller.signal)
			: undefined;
	let diagnosticReady = markerReady;
	// Startup may fail before the pidfile hook awaits the fixture; cancellation must still be observed.
	void markerReady?.catch(() => {});
	const spawnOriginal = childProcess.spawn;
	const diagnostic: { child?: ChildProcess } = {};
	const spawnSpy = markerReady
		? vi.spyOn(childProcess, "spawn").mockImplementation((...args: Parameters<typeof spawnOriginal>) => {
				const child = spawnOriginal(...args);
				if (markerReady && args[1]?.[0] === readinessDiagnosticFixture) {
					diagnostic.child = child;
					diagnosticReady = Promise.race([
						markerReady,
						once(child, "exit", { signal: controller.signal }).then(([code, signal]) => {
							throw new Error(`diagnostic fixture exited before stderr marker (code ${code}, signal ${signal})`);
						}),
					]);
					void diagnosticReady.catch(() => {});
				}
				return child;
			})
		: undefined;
	// ensureHost imports the native named export; observe its real child without a product seam.
	if (spawnSpy) syncBuiltinESMExports();
	const cleanup = () => {
		if (!diagnosticCleanups.delete(cleanup)) return;
		controller.abort();
		spawnSpy?.mockRestore();
		if (spawnSpy) syncBuiltinESMExports();
	};
	// A Vitest timeout does not unwind a pending ensureHost await.
	diagnosticCleanups.add(cleanup);
	try {
		return await ensureHost({
			agentDir: qa.agentDir,
			socket: qa.socket,
			_test: {
				readinessTimeoutMs: overrides.readinessTimeoutMs,
				stopTimeoutMs: overrides.stopTimeoutMs,
				spawn: overrides.spawn ?? {
					command: process.execPath,
					args: [fixture, qa.socket, VERSION, CAPABILITIES, "answer"],
				},
				readProcessStartTime: overrides.readProcessStartTime,
				beforePidFileWrite: async () => {
					await diagnosticReady;
					await overrides.beforePidFileWrite?.();
				},
			},
		});
	} catch (error) {
		// A failed spawn has no pid; preserve its asynchronous error rather than the generic
		// ensureHost failure thrown before the pidfile hook can await diagnosticReady.
		if (diagnostic.child && diagnostic.child.pid === undefined) await diagnosticReady;
		throw error;
	} finally {
		cleanup();
	}
}

/** A fixture host nobody registers, answering on its sandbox socket. Returns its pid. */
async function spawnFixture(qa: Qa): Promise<number> {
	const child = spawn(process.execPath, [fixture, qa.socket, VERSION, CAPABILITIES, "gated"], {
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
	});
	children.push(child);
	await waitForProtocol(child);
	if (child.pid === undefined) throw new Error("fixture did not spawn");
	return child.pid;
}

async function startManagedFixture(
	qa: Qa,
	options: {
		serverVersion?: string;
		capabilities?: string;
		writer?: Writer;
		identity?: Record<string, unknown>;
	} = {},
): Promise<Managed> {
	const child = spawn(
		process.execPath,
		[
			fixture,
			qa.socket,
			options.serverVersion ?? VERSION,
			options.capabilities ?? CAPABILITIES,
			"gated",
			JSON.stringify(options.identity ?? {}),
		],
		{ detached: true, stdio: ["pipe", "pipe", "pipe"] },
	);
	children.push(child);
	await waitForProtocol(child);
	return register(qa, child, options.writer ?? "self");
}

/**
 * A managed host that does NOT answer on the socket: the shape a wedged or dead host leaves behind,
 * where the only thing standing between an ensure and a signal is the pidfile's writer.
 */
async function startManagedProcess(
	qa: Qa,
	options: { writer: Writer; ignoreTerm?: boolean; selfWriterStartTime?: string },
): Promise<Managed> {
	const script = options.ignoreTerm
		? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
		: "setInterval(() => {}, 1000)";
	const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
	children.push(child);
	return register(qa, child, options.writer, options.selfWriterStartTime);
}

/** A live process listening on the public path that is not a registered host and never answers. */
async function startUnregisteredListener(socketPath: string): Promise<ChildProcess> {
	const script = [
		'const net = require("node:net");',
		'net.createServer(() => {}).listen(process.env.HELD_SOCKET, () => process.stdout.write("listening\\n"));',
		"setInterval(() => {}, 1000);",
	].join(" ");
	const child = spawn(process.execPath, ["-e", script], {
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...hostSpawnEnv(), HELD_SOCKET: socketPath },
	});
	children.push(child);
	await new Promise<void>((resolve, reject) => {
		child.stdout?.once("data", () => resolve());
		child.once("exit", (code) => reject(new Error(`listener exited before listening (code ${code})`)));
	});
	return child;
}

/**
 * An unregistered listener that answers get_protocol_info only when the test releases it: a slow
 * host whose timing the test drives. `probed` settles when the first probe reaches it.
 */
async function startGatedListener(socketPath: string): Promise<{
	child: ChildProcess;
	probed: Promise<void>;
	release: () => void;
}> {
	const child = spawn(process.execPath, [fixture, socketPath, VERSION, CAPABILITIES, "gated"], {
		stdio: ["pipe", "pipe", "ignore"],
	});
	children.push(child);
	let resolveProbed!: () => void;
	const probed = new Promise<void>((resolve) => (resolveProbed = resolve));
	await new Promise<void>((resolve, reject) => {
		child.stdout?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			if (text.includes("listening")) resolve();
			if (text.includes("probe")) resolveProbed();
		});
		child.once("exit", (code) => reject(new Error(`gated listener exited before listening (code ${code})`)));
	});
	return { child, probed, release: () => child.stdin?.write("go\n") };
}

/**
 * A socket entry with nobody behind it: a listener bound the path and was SIGKILLed, which leaves
 * the filesystem entry in place (only a clean close unlinks it). Connecting to it is refused.
 */
async function leaveStaleEntry(socketPath: string): Promise<void> {
	const script = [
		'const net = require("node:net"), fs = require("node:fs");',
		"try { fs.unlinkSync(process.env.STALE_SOCKET) } catch {}",
		'net.createServer(() => {}).listen(process.env.STALE_SOCKET, () => process.stdout.write("listening\\n"));',
		"setInterval(() => {}, 1000);",
	].join(" ");
	const child = spawn(process.execPath, ["-e", script], {
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...hostSpawnEnv(), STALE_SOCKET: socketPath },
	});
	children.push(child);
	await new Promise<void>((resolve, reject) => {
		child.stdout?.once("data", () => resolve());
		child.once("exit", (code) => reject(new Error(`stale-entry listener exited before listening (code ${code})`)));
	});
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	child.kill("SIGKILL");
	await exited;
	await access(socketPath);
}

/**
 * A registered process that still OWNS the endpoint but never answers. On POSIX that is a bound
 * socket entry nobody answers behind (`startBusySocketHost`); a win32 named pipe has no entry to
 * own or lose, so there the bare registered process is the same shape.
 */
async function startSilentOwner(qa: Qa, writer: Writer): Promise<Managed> {
	return process.platform === "win32" ? startManagedProcess(qa, { writer }) : startBusySocketHost(qa, writer);
}

/**
 * A host that is ALIVE and OWNS the socket, but never answers: it accepts every connection and then
 * stays silent. That is a busy daemon, not a dead one, and the difference decides whether an ensure
 * may end it. The path arrives by env (an `-e` script's argv is not worth relying on) and a stale
 * path is removed first, so a reused scratch directory cannot fail the listen.
 */
async function startBusySocketHost(qa: Qa, writer: Writer): Promise<Managed> {
	const script = [
		'const net = require("node:net"), fs = require("node:fs");',
		"try { fs.unlinkSync(process.env.BUSY_SOCKET) } catch {}",
		"const server = net.createServer(() => {});",
		'server.on("error", (error) => { process.stderr.write(String(error)); process.exit(1) });',
		'server.listen(process.env.BUSY_SOCKET, () => process.stdout.write("listening\\n"));',
		"setInterval(() => {}, 1000);",
	].join(" ");
	const child = spawn(process.execPath, ["-e", script], {
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...hostSpawnEnv(), BUSY_SOCKET: qa.socket },
	});
	children.push(child);
	await new Promise<void>((resolve, reject) => {
		child.stdout?.once("data", () => resolve());
		child.stderr?.once("data", (chunk: Buffer) =>
			reject(new Error(`busy host failed to listen: ${chunk.toString("utf8")}`)),
		);
		child.once("exit", (code) => reject(new Error(`busy host exited before listening (code ${code})`)));
	});
	return register(qa, child, writer);
}

async function register(qa: Qa, child: ChildProcess, writer: Writer, selfWriterStartTime?: string): Promise<Managed> {
	if (child.pid === undefined) throw new Error("managed host did not spawn");
	// waitForStartTime returns undefined when every identity probe inside the budget is starved
	// (a loaded windows-latest runner makes each Get-CimInstance call outlive its 1 s default) while
	// the child is still alive. Production gives that wait 10 s; the fixture must not be stricter,
	// and a live child with no identity yet is an observability gap, not a spawn failure (#1817).
	const processStartTime = await waitForStartTime(child.pid, 10_000);
	if (processStartTime === undefined) {
		if (!processIsLive(child.pid)) throw new Error("managed host died before publishing its identity");
		throw new Error(`managed host ${child.pid} is live but its identity probe was starved for 10 s`);
	}
	await writeRegistration(
		qa,
		{ pid: child.pid, processStartTime },
		await writerRecord(writer, child.pid, selfWriterStartTime),
	);
	await writeFile(daemonPaths(qa).settingsFile, `${JSON.stringify({ socket: qa.socket })}\n`, { mode: 0o600 });
	return { pid: child.pid, pidFile: { pid: child.pid, processStartTime } };
}

async function writerRecord(
	writer: Writer,
	hostPid: number,
	selfWriterStartTime?: string,
): Promise<{ pid: number; startTime: string | null }> {
	if (writer === "self") {
		return { pid: process.pid, startTime: selfWriterStartTime ?? (await readFixtureStartTime(process.pid)) ?? null };
	}
	// A recycled pid carries this process's number with somebody else's start time.
	if (writer === "recycled-pid") return { pid: process.pid, startTime: "1970-01-01T00:00:00.000Z" };
	return { pid: hostPid, startTime: (await readFixtureStartTime(hostPid)) ?? null };
}

async function protocolInfo(socketPath: string): Promise<Record<string, unknown>> {
	const secret = process.platform === "win32" ? await readSocketSecret(socketSecretPath(socketPath)) : undefined;
	return new Promise((resolve, reject) => {
		const socket = createConnection(resolveSocketTransportAddress(socketPath, process.platform, secret));
		let buffer = "";
		const timer = setTimeout(() => finish(new Error("protocol timeout")), 1_000);
		const finish = (error?: Error, value?: Record<string, unknown>) => {
			clearTimeout(timer);
			socket.destroy();
			error ? reject(error) : resolve(value!);
		};
		socket.once("connect", () => {
			if (secret) sendSocketHandshake(socket, secret);
			socket.write('{"id":"probe","type":"get_protocol_info"}\n');
		});
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline !== -1) finish(undefined, JSON.parse(buffer.slice(0, newline)));
		});
		socket.once("error", finish);
	});
}

function waitForProtocol(child: ChildProcess): Promise<void> {
	// #4722: setup observes the fixture's existing listen signal, not a second wall-clock
	// deadline that can expire before the child runs. The owning test bounds this wait.
	return new Promise((resolve, reject) => {
		let output = "";
		let stderr = "";
		let listened = false;
		// Failure hooks run after teardown, which may already have closed this child.
		// Retain setup diagnostics until the owning test's failure is reported.
		onTestFailed(() => {
			if (listened) return;
			throw new Error("fixture did not listen before the owning test failed", {
				cause: { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, stderr },
			});
		});
		const finish = (error?: Error | null) => {
			child.off("error", finish);
			child.off("close", closed);
			child.stdout?.off("data", listening);
			child.stderr?.off("data", diagnostic);
			child.stdin?.off("error", finish);
			error ? reject(error) : resolve();
		};
		const diagnostic = (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		};
		const closed = (code: number | null, signal: NodeJS.Signals | null) =>
			finish(new Error(`fixture exited before listening (code ${code}, signal ${signal}): ${stderr}`));
		const listening = (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (!output.split("\n").includes("listening")) return;
			listened = true;
			child.stdout?.off("data", listening);
			// Release the existing protocol gate immediately: these fixtures answer normally.
			// The orphan launcher already released its child and only forwards its output.
			if (child.stdin) child.stdin.end("go\n", () => finish());
			else finish();
		};
		child.once("error", finish);
		child.once("close", closed);
		child.stdout?.on("data", listening);
		child.stderr?.on("data", diagnostic);
		child.stdin?.once("error", finish);
	});
}

async function expectGone(pidFile: { pid: number; processStartTime: string }): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (Date.now() <= deadline) {
		if (!(await processMatchesPidFile(pidFile, readProcessStartTime))) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`pid ${pidFile.pid} remained alive`);
}

async function stopManagedRoot(root: string): Promise<void> {
	const agentDir = join(root, "agent");
	const registered = await readHostRegistration(
		createHostDaemonPaths({ socket: join(root, "rpc.sock"), agentDir }),
	).catch(() => undefined);
	const record = registered?.record;
	if (!record || record.processStartTime === null) return;
	const identity = { pid: record.pid, processStartTime: record.processStartTime };
	if (!(await processMatchesPidFile(identity, readProcessStartTime))) return;
	process.kill(identity.pid, "SIGKILL");
	await expectGone(identity);
}

describe("protocol setup diagnostics", () => {
	let failureCauses: unknown[] = [];
	it.fails("attaches stderr and lifecycle when the owning test fails before listening", async () => {
		onTestFailed(({ task }) => {
			failureCauses = task.result?.errors?.map((error) => error.cause) ?? [];
		});
		const child = spawn(
			process.execPath,
			["-e", "process.stderr.write('CONTROLLED_PROTOCOL_SETUP_DIAGNOSTIC'); process.stdin.resume();"],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		children.push(child);
		const diagnosticReady = new Promise<void>((resolve) => child.stderr?.once("data", () => resolve()));
		void waitForProtocol(child).catch(() => {});
		await diagnosticReady;
		throw new Error("controlled owning-test failure while fixture setup is pending");
	});
	afterAll(() => {
		// This assertion is outside the expected-failure test, so missing diagnostics fail the suite.
		expect(failureCauses).toContainEqual(
			expect.objectContaining({
				stderr: "CONTROLLED_PROTOCOL_SETUP_DIAGNOSTIC",
				pid: expect.any(Number),
				exitCode: null,
				signalCode: "SIGKILL",
			}),
		);
	});
});

describe("processMatchesPidFile", () => {
	it("retries a probe that fails transiently against a live pid and then answers", async () => {
		let failures = 2;
		let calls = 0;
		const matches = await processMatchesPidFile(
			{ pid: process.pid, processStartTime: "2026-10-08T12:00:00.000Z" },
			async () => {
				calls += 1;
				if (failures > 0) {
					failures -= 1;
					throw new Error("Command failed: powershell.exe -NoProfile");
				}
				return "2026-10-08T12:00:00.000Z";
			},
			() => true,
			{ attempts: 5, delayMs: 5 },
		);
		expect(matches).toBe(true);
		expect(calls).toBe(3);
	});

	it("reads a pidfile without an identity guard as unreadable while the pid is live", async () => {
		await expect(
			processMatchesPidFile(
				{ pid: process.pid, processStartTime: null },
				async () => "ignored",
				() => true,
				{
					attempts: 1,
				},
			),
		).rejects.toBeInstanceOf(ProcessIdentityUnreadableError);
	});

	it("reads a pidfile without an identity guard as gone once the pid is not live", async () => {
		await expect(
			processMatchesPidFile(
				{ pid: 4_294_967_294, processStartTime: null },
				async () => "ignored",
				() => false,
				{
					attempts: 1,
				},
			),
		).resolves.toBe(false);
	});

	it("reads a failing probe against a dead pid as gone without retrying", async () => {
		let calls = 0;
		const matches = await processMatchesPidFile(
			{ pid: 999_999, processStartTime: "x" },
			async () => {
				calls += 1;
				throw new Error("Command failed: powershell.exe -NoProfile");
			},
			() => false,
			{ attempts: 5, delayMs: 5 },
		);
		expect(matches).toBe(false);
		expect(calls).toBe(1);
	});

	it("surfaces an exhausted probe on a live pid as ProcessIdentityUnreadableError, not the raw probe error", async () => {
		await expect(
			processMatchesPidFile(
				{ pid: process.pid, processStartTime: "self" },
				async () => {
					throw new Error("Command failed: powershell.exe -NoProfile");
				},
				() => true,
				{ attempts: 3, delayMs: 5 },
			),
		).rejects.toBeInstanceOf(ProcessIdentityUnreadableError);
	});
});
