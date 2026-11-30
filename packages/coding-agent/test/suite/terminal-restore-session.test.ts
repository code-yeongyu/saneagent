import { SessionRegistry, TerminalSession } from "@earendil-works/pi-pty";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { registerTerminalExtension } from "../../src/core/extensions/builtin/terminal/extension.ts";
import {
	acquireTerminalLease,
	currentLeaseToken,
	type LeaseRecord,
} from "../../src/core/extensions/builtin/terminal/manifest-lease.ts";
import { processBootAtMs } from "../../src/core/extensions/builtin/terminal/process-identity.ts";
import { readProcessStartMs } from "../../src/core/extensions/builtin/terminal/process-start-probe.ts";
import {
	RESTORE_DIGEST_CUSTOM_TYPE,
	UNATTENDED_RESTORE_REMINDER,
} from "../../src/core/extensions/builtin/terminal/restore-digest.ts";
import {
	restoreSessionTestHooks,
	whenRestoreDecided,
} from "../../src/core/extensions/builtin/terminal/restore-session.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import {
	createSessionGeneration,
	firstText,
	type SentMessage,
	type SessionGeneration,
} from "./terminal-restore-session-harness.ts";
import { ShutdownDiagnostics } from "./terminal-restore-shutdown-diagnostics.ts";

const leaseFaults = vi.hoisted(() => ({ failNextAcquires: 0 }));
let shutdownDiagnostics = new ShutdownDiagnostics();
const terminalStart = TerminalSession.prototype.start;
const terminalKill = TerminalSession.prototype.kill;
const terminalWaitExit = TerminalSession.prototype.waitExit;
const registryTeardown = SessionRegistry.prototype.teardown;

vi.mock("../../src/core/extensions/builtin/terminal/restore-session.ts", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../src/core/extensions/builtin/terminal/restore-session.ts")>();
	return {
		...original,
		stopPersistence: (state: Parameters<typeof original.stopPersistence>[0], sessionKey: string) =>
			original.stopPersistence(shutdownDiagnostics.persistence(state), sessionKey),
	};
});

vi.mock("../../src/core/extensions/builtin/terminal/manifest-lease.ts", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("../../src/core/extensions/builtin/terminal/manifest-lease.ts")>();
	return {
		...original,
		releaseTerminalLease: (...args: Parameters<typeof original.releaseTerminalLease>) =>
			shutdownDiagnostics.observe("lease release", () => original.releaseTerminalLease(...args)),
		acquireTerminalLease: (...args: Parameters<typeof original.acquireTerminalLease>) => {
			if (leaseFaults.failNextAcquires > 0) {
				leaseFaults.failNextAcquires -= 1;
				return Promise.reject(new Error("terminal lease kept changing while it was being acquired"));
			}
			return original.acquireTerminalLease(...args);
		},
	};
});

interface DigestDetails {
	outcome: string;
	monitors: Array<{ monitorId: string; outcome: string; reason?: string; orphan?: { pid: number; action: string } }>;
}

function digests(generation: SessionGeneration): SentMessage[] {
	return generation.sent.filter((entry) => entry.message.customType === RESTORE_DIGEST_CUSTOM_TYPE);
}

function detailsOf(entry: SentMessage | undefined): DigestDetails {
	return (entry?.message.details ?? { outcome: "none", monitors: [] }) as DigestDetails;
}

function heldStatus(generation: SessionGeneration): string | undefined {
	return generation.statuses.map(([, text]) => text).find((text) => text?.includes("held by pid"));
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe.runIf(process.platform !== "win32")("terminal restore session: lease, keeper, orphan, one digest", () => {
	const savedForcePipe = process.env.SENPI_PTY_FORCE_PIPE;
	const savedAgentDir = process.env.SENPI_CODING_AGENT_DIR;
	let tmp: string;
	let cwd: string;
	let sessionDir: string;
	let stateDir: string;
	let sessionId: string;
	let live: SessionGeneration[];
	let children: ChildProcess[];
	let counter = 0;

	beforeEach(() => {
		shutdownDiagnostics = new ShutdownDiagnostics();
		vi.spyOn(TerminalSession.prototype, "start").mockImplementation(function (this: TerminalSession) {
			const result = terminalStart.call(this);
			shutdownDiagnostics.observeSession(this);
			return result;
		});
		vi.spyOn(TerminalSession.prototype, "kill").mockImplementation(function (this: TerminalSession, signal) {
			return shutdownDiagnostics.observe("registry signal", () => terminalKill.call(this, signal), {
				pid: this.pid,
				signal: signal ?? "SIGTERM",
			});
		});
		vi.spyOn(TerminalSession.prototype, "waitExit").mockImplementation(function (this: TerminalSession) {
			return shutdownDiagnostics.observe("registry exit", () => terminalWaitExit.call(this), { pid: this.pid });
		});
		vi.spyOn(SessionRegistry.prototype, "teardown").mockImplementation(function (this: SessionRegistry) {
			return shutdownDiagnostics.observe("registry", () => registryTeardown.call(this));
		});
		initTheme("dark");
		process.env.SENPI_PTY_FORCE_PIPE = "1";
		tmp = mkdtempSync(join(tmpdir(), "senpi-restore-session-"));
		process.env.SENPI_CODING_AGENT_DIR = join(tmp, "agent-home");
		cwd = join(tmp, "project");
		sessionDir = join(tmp, "sessions");
		mkdirSync(join(cwd, ".senpi"), { recursive: true });
		sessionId = `restore-session-${Date.now().toString(36)}-${++counter}`;
		stateDir = join(sessionDir, "extensions", "terminal");
		live = [];
		children = [];
		// #4724: preserve the pending await/resource evidence even when afterEach exceeds its hook budget.
		onTestFailed(() => {
			console.error(
				"terminal restore shutdown diagnostics:",
				JSON.stringify(shutdownDiagnostics.snapshot(live, tmp, children, leasePath()), null, 2),
			);
		});
		restoreSessionTestHooks.keeperIntervalMs = 50;
		// The production grace: a shorter one lets a loaded host's shell start-up outlast the window,
		// so a script that exits 127 would read as still running.
		restoreSessionTestHooks.graceMs = 2_000;
	});

	afterEach(async () => {
		for (const generation of live)
			await shutdownDiagnostics.shutdown(generation, () =>
				generation.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }),
			);
		for (const child of children) child.kill("SIGKILL");
		restoreSessionTestHooks.keeperIntervalMs = undefined;
		restoreSessionTestHooks.graceMs = undefined;
		rmSync(tmp, { recursive: true, force: true });
		if (savedForcePipe === undefined) delete process.env.SENPI_PTY_FORCE_PIPE;
		else process.env.SENPI_PTY_FORCE_PIPE = savedForcePipe;
		if (savedAgentDir === undefined) delete process.env.SENPI_CODING_AGENT_DIR;
		else process.env.SENPI_CODING_AGENT_DIR = savedAgentDir;
		vi.restoreAllMocks();
	});

	const encoded = () => encodeURIComponent(sessionId);
	const leasePath = () => join(stateDir, `${encoded()}.lease`);
	const manifestPath = () => join(stateDir, `${encoded()}.json`);

	function build(options: { mode?: string; withModel?: boolean } = {}): SessionGeneration {
		const generation = createSessionGeneration({ cwd, sessionId, sessionDir, ...options });
		registerTerminalExtension(generation.pi);
		live.push(generation);
		shutdownDiagnostics.register(generation);
		return generation;
	}

	async function start(reason: string, options: { mode?: string; withModel?: boolean } = {}) {
		const generation = build(options);
		await generation.emit("session_start", { type: "session_start", reason });
		return generation;
	}

	function writeManifest(monitors: Array<Record<string, unknown>>): void {
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(
			manifestPath(),
			JSON.stringify({ version: 1, sessionId, monitors, backgroundSessions: [], updatedAt: Date.now() - 60_000 }),
		);
	}

	function persistedWatch(monitorId: string, command: string): Record<string, unknown> {
		const now = Date.now();
		return {
			monitorId,
			sessionId,
			description: `watch ${monitorId}`,
			runtimeKind: "command",
			durabilityClass: "restartable-command",
			command,
			cwd,
			createdAt: now - 120_000,
			expiresAt: now + 86_400_000,
			persistent: true,
			suspended: true,
			lastCheckpoint: null,
			deliveryPaused: false,
			fireWindow: { startMs: now - 120_000, count: 0 },
		};
	}

	/** A live unrelated process to stand in as the foreign holder; `startedAtMs` is its real or a forged start. */
	async function foreignHolderLease(options: { forgeStart?: boolean } = {}): Promise<ChildProcess> {
		const child = spawn("sleep", ["300"], { stdio: "ignore" });
		children.push(child);
		const pid = child.pid ?? 0;
		const realStart = (await readProcessStartMs(pid)) ?? Date.now();
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(
			leasePath(),
			JSON.stringify({
				v: 2,
				token: "foreign-token",
				pid,
				startedAtMs: Date.now(),
				acquiredAtMs: Date.now(),
				bootAtMs: await processBootAtMs(),
				processStartedAtMs: options.forgeStart ? realStart - 3_600_000 : realStart,
			} satisfies Required<LeaseRecord>),
		);
		return child;
	}

	async function exited(child: ChildProcess): Promise<void> {
		if (child.exitCode !== null || child.signalCode !== null) return;
		await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	}

	it("(a) a crash leaves the watcher running; the next process stops it, re-spawns once, and reports it", async () => {
		const first = await start("startup");
		const created = await first.tools.get("monitor")?.execute("tick", {
			description: "ticker",
			command: "while true; do echo tick; sleep 1; done",
			persistent: true,
		});
		expect(created?.isError, firstText(created)).toBeFalsy();
		const monitorId = String(created?.details?.monitor_id);
		const saved = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
			monitors: Array<{ monitorId: string; runtime?: { pid: number } }>;
		};
		const oldPid = saved.monitors.find((entry) => entry.monitorId === monitorId)?.runtime?.pid ?? 0;
		expect(isAlive(oldPid)).toBe(true);
		live = live.filter((generation) => generation !== first);
		// A crash, as the next process sees it: the lease names a pid that no longer exists.
		const dead = spawn("true", { stdio: "ignore" });
		await exited(dead);
		const lease = JSON.parse(readFileSync(leasePath(), "utf8")) as Record<string, unknown>;
		writeFileSync(leasePath(), JSON.stringify({ ...lease, pid: dead.pid, token: "crashed-process-token" }));

		const second = await start("startup");
		await whenRestoreDecided(sessionId);
		expect(digests(second)).toHaveLength(1);
		expect(detailsOf(digests(second)[0]).monitors).toEqual([
			expect.objectContaining({ monitorId, outcome: "restored", orphan: { pid: oldPid, action: "killed" } }),
		]);
		expect(isAlive(oldPid)).toBe(false);
	});

	it("(k) a background job alive after a crash wakes the next process with a turn told to report and wait (senpi#7689)", async () => {
		const first = await start("startup");
		const started = await first.tools.get("bash")?.execute("job", { command: "sleep 300", run_in_background: true });
		expect(started?.isError, firstText(started)).toBeFalsy();
		const saved = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
			backgroundSessions: Array<{ id: string; runtime?: { pid: number } }>;
		};
		const jobPid = saved.backgroundSessions[0]?.runtime?.pid ?? 0;
		expect(isAlive(jobPid)).toBe(true);
		live = live.filter((generation) => generation !== first);
		const dead = spawn("true", { stdio: "ignore" });
		await exited(dead);
		const lease = JSON.parse(readFileSync(leasePath(), "utf8")) as Record<string, unknown>;
		writeFileSync(leasePath(), JSON.stringify({ ...lease, pid: dead.pid, token: "crashed-process-token" }));

		try {
			const second = await start("startup");
			await whenRestoreDecided(sessionId);
			const [digest] = digests(second);
			const details = digest?.message.details as { backgroundSessions?: unknown[] } | undefined;
			expect(details?.backgroundSessions).toEqual([expect.objectContaining({ outcome: "running", pid: jobPid })]);
			expect(digest?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
			expect(digest?.message.content.endsWith(`\n\n${UNATTENDED_RESTORE_REMINDER}`)).toBe(true);
			expect(second.notices.some((notice) => notice.includes(UNATTENDED_RESTORE_REMINDER))).toBe(false);
		} finally {
			if (isAlive(jobPid)) process.kill(jobPid, "SIGKILL");
		}
	});

	it("(a2) two crashes in a row still leave exactly one watcher: the restore records the new process", async () => {
		const crash = async (): Promise<void> => {
			const dead = spawn("true", { stdio: "ignore" });
			await exited(dead);
			const lease = JSON.parse(readFileSync(leasePath(), "utf8")) as Record<string, unknown>;
			writeFileSync(leasePath(), JSON.stringify({ ...lease, pid: dead.pid, token: `crashed-${dead.pid}` }));
		};
		const runtimePid = (monitorId: string): number => {
			const saved = JSON.parse(readFileSync(manifestPath(), "utf8")) as {
				monitors: Array<{ monitorId: string; runtime?: { pid: number } }>;
			};
			return saved.monitors.find((entry) => entry.monitorId === monitorId)?.runtime?.pid ?? 0;
		};
		const first = await start("startup");
		const created = await first.tools.get("monitor")?.execute("tick", {
			description: "ticker",
			command: "while true; do echo tick; sleep 1; done",
			persistent: true,
		});
		const monitorId = String(created?.details?.monitor_id);
		const originalPid = runtimePid(monitorId);
		live = live.filter((generation) => generation !== first);
		await crash();

		const second = await start("startup");
		await whenRestoreDecided(sessionId);
		const respawnedPid = runtimePid(monitorId);
		expect(respawnedPid).not.toBe(originalPid);
		expect(isAlive(respawnedPid)).toBe(true);
		live = live.filter((generation) => generation !== second);
		await crash();

		const third = await start("startup");
		await whenRestoreDecided(sessionId);
		expect(detailsOf(digests(third)[0]).monitors).toEqual([
			expect.objectContaining({ monitorId, outcome: "restored", orphan: { pid: respawnedPid, action: "killed" } }),
		]);
		expect(isAlive(respawnedPid)).toBe(false);
	});

	it("(a3) a watch that did not come back is gone from the manifest: a second restart never re-runs it", async () => {
		const runs = join(tmp, "runs.log");
		writeManifest([persistedWatch("mon_COMPLETEDONCE01", `echo run >> '${runs}'`)]);
		const first = await start("resume");
		await whenRestoreDecided(sessionId);
		expect(detailsOf(digests(first)[0]).monitors.map((entry) => entry.outcome)).toEqual(["completed"]);
		expect(existsSync(manifestPath())).toBe(false);
		await first.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		live = live.filter((generation) => generation !== first);

		const second = await start("resume");
		await whenRestoreDecided(sessionId);
		expect(digests(second)).toEqual([]);
		expect(readFileSync(runs, "utf8").trim().split("\n")).toEqual(["run"]);
	});

	it("(b) a live foreign holder defers the restore; its exit hands the session over with exactly one digest", async () => {
		writeManifest([persistedWatch("mon_TAKEOVER00000001", "cat")]);
		const holder = await foreignHolderLease();
		const generation = await start("resume");
		expect(heldStatus(generation)).toContain(`held by pid ${holder.pid}`);
		expect(digests(generation).filter((entry) => detailsOf(entry).outcome === "decided")).toEqual([]);

		holder.kill("SIGKILL");
		await exited(holder);
		await whenRestoreDecided(sessionId);
		const decided = digests(generation).filter((entry) => detailsOf(entry).outcome === "decided");
		expect(decided).toHaveLength(1);
		expect(detailsOf(decided[0]).monitors).toEqual([
			expect.objectContaining({ monitorId: "mon_TAKEOVER00000001", outcome: "restored" }),
		]);
	});

	it("(c) a lease whose pid was reused by an unrelated process is reclaimed at once", async () => {
		writeManifest([persistedWatch("mon_PIDREUSED000001", "cat")]);
		await foreignHolderLease({ forgeStart: true });
		const generation = await start("resume");
		await whenRestoreDecided(sessionId);
		expect(heldStatus(generation)).toBeUndefined();
		expect(detailsOf(digests(generation)[0]).monitors[0]).toMatchObject({ outcome: "restored" });
	});

	it("(d) a watch whose script is gone is lost with its non-zero exit code; lost and expired state dirs are removed", async () => {
		const expired = { ...persistedWatch("mon_EXPIREDWATCH001", "cat"), expiresAt: Date.now() - 1_000 };
		writeManifest([persistedWatch("mon_MISSINGSCRIPT01", `sh ${join(tmp, "missing.sh")}`), expired]);
		const stateDirOf = (monitorId: string) => join(stateDir, "state", monitorId);
		for (const monitorId of ["mon_MISSINGSCRIPT01", "mon_EXPIREDWATCH001"]) {
			mkdirSync(stateDirOf(monitorId), { recursive: true });
			writeFileSync(join(stateDirOf(monitorId), "base"), "baseline");
		}
		const generation = await start("resume");
		await whenRestoreDecided(sessionId);
		expect(detailsOf(digests(generation)[0]).monitors.map((entry) => [entry.monitorId, entry.outcome])).toEqual([
			["mon_MISSINGSCRIPT01", "lost"],
			["mon_EXPIREDWATCH001", "expired"],
		]);
		expect(detailsOf(digests(generation)[0]).monitors[0]).toMatchObject({
			reason: expect.stringMatching(/^exited [1-9]\d* in \d+ms: .*missing\.sh/),
		});
		expect(existsSync(stateDirOf("mon_MISSINGSCRIPT01"))).toBe(false);
		expect(existsSync(stateDirOf("mon_EXPIREDWATCH001"))).toBe(false);
		expect(digests(generation)[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	});

	it("(e) two processes racing for one session: exactly one acquires the lease", async () => {
		mkdirSync(stateDir, { recursive: true });
		const script = `import { acquireTerminalLease } from ${JSON.stringify(join(import.meta.dirname, "../../src/core/extensions/builtin/terminal/manifest-lease.ts"))};
const r = await acquireTerminalLease({ dir: process.argv[1], encodedSessionId: process.argv[2] });
console.log(JSON.stringify({ acquired: r.acquired }));
await new Promise((resolve) => setTimeout(resolve, 3000));`;
		const other = spawn(
			process.execPath.includes("bun") ? process.execPath : "bun",
			["-e", script, stateDir, encoded()],
			{
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		children.push(other);
		const [mine, theirs] = await Promise.all([
			acquireTerminalLease({ dir: stateDir, encodedSessionId: encoded() }),
			new Promise<{ acquired: boolean }>((resolve) => {
				other.stdout?.once("data", (chunk: Buffer) =>
					resolve(JSON.parse(chunk.toString()) as { acquired: boolean }),
				);
			}),
		]);
		expect([mine.acquired, theirs.acquired].filter(Boolean)).toHaveLength(1);
	});

	it("(f) with no model bound yet the decided digest waits, then arrives once on model_select", async () => {
		writeManifest([persistedWatch("mon_NOMODELYET00001", "cat")]);
		const generation = await start("resume", { withModel: false });
		await whenRestoreDecided(sessionId);
		expect(digests(generation)).toEqual([]);
		const model = { id: "test-model", api: "openai-completions" };
		generation.setModel(model);
		await generation.emit("model_select", { type: "model_select", model });
		await generation.emit("model_select", { type: "model_select", model });
		expect(digests(generation)).toHaveLength(1);
	});

	it("(g2) an unreadable manifest is left exactly as it was (fail closed)", async () => {
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(manifestPath(), "{not a manifest");
		const generation = await start("resume");
		await whenRestoreDecided(sessionId);
		expect(detailsOf(digests(generation)[0]).outcome).toBe("corrupt");
		expect(readFileSync(manifestPath(), "utf8")).toBe("{not a manifest");
	});

	it("(j) an acquire that fails at session start waits, then the keeper takes over and restores once", async () => {
		writeManifest([persistedWatch("mon_ACQUIREFAILS001", "cat")]);
		leaseFaults.failNextAcquires = 1;
		const generation = await start("resume");
		expect(generation.statuses.map(([, text]) => text)).toContain("monitors waiting for the session lease");
		await whenRestoreDecided(sessionId);
		const decided = digests(generation).filter((entry) => detailsOf(entry).outcome === "decided");
		expect(decided).toHaveLength(1);
		expect(detailsOf(decided[0]).monitors).toEqual([
			expect.objectContaining({ monitorId: "mon_ACQUIREFAILS001", outcome: "restored" }),
		]);
	});

	it("(g) a print-mode start restores nothing and takes no lease", async () => {
		writeManifest([persistedWatch("mon_PRINTMODE000001", "cat")]);
		const generation = await start("startup", { mode: "print" });
		expect(digests(generation)).toEqual([]);
		expect(existsSync(leasePath())).toBe(false);
	});

	it("(h) an in-process /resume restores the watches and rotates the token, never 'held by'", async () => {
		writeManifest([persistedWatch("mon_INPROCRESUME01", "cat")]);
		const generation = await start("startup");
		await whenRestoreDecided(sessionId);
		const firstToken = currentLeaseToken(encoded());
		await generation.emit("session_shutdown", { type: "session_shutdown", reason: "resume" });
		await generation.emit("session_start", { type: "session_start", reason: "resume" });
		await whenRestoreDecided(sessionId);
		expect(heldStatus(generation)).toBeUndefined();
		expect(currentLeaseToken(encoded())).not.toBe(firstToken);
		expect(detailsOf(digests(generation).at(-1)).monitors[0]).toMatchObject({
			monitorId: "mon_INPROCRESUME01",
			outcome: "restored",
		});
	});

	it("(h2) a lease this process never released (shutdown cut short) is re-entered, not 'held by'", async () => {
		writeManifest([persistedWatch("mon_SELFREENTRY001", "cat")]);
		const generation = await start("startup");
		await whenRestoreDecided(sessionId);
		const stale = readFileSync(leasePath(), "utf8");
		await generation.emit("session_shutdown", { type: "session_shutdown", reason: "resume" });
		writeFileSync(leasePath(), stale);
		writeManifest([persistedWatch("mon_SELFREENTRY001", "cat")]);
		await generation.emit("session_start", { type: "session_start", reason: "resume" });
		await whenRestoreDecided(sessionId);
		expect(heldStatus(generation)).toBeUndefined();
		expect(detailsOf(digests(generation).at(-1)).monitors[0]).toMatchObject({ outcome: "restored" });
	});

	it("(i) a watch created while waiting on a foreign holder is on disk after the takeover", async () => {
		writeManifest([persistedWatch("mon_WAITERBASE0001", "cat")]);
		const holder = await foreignHolderLease();
		const generation = await start("resume");
		const created = await generation.tools.get("monitor")?.execute("waiter", {
			description: "created while held",
			command: "cat",
			persistent: true,
		});
		expect(created?.isError, firstText(created)).toBeFalsy();
		holder.kill("SIGKILL");
		await exited(holder);
		await whenRestoreDecided(sessionId);
		await generation.emit("session_shutdown", { type: "session_shutdown", reason: "quit" });
		live = live.filter((entry) => entry !== generation);
		const saved = JSON.parse(readFileSync(manifestPath(), "utf8")) as { monitors: Array<{ description: string }> };
		expect(saved.monitors.map((entry) => entry.description).sort()).toEqual([
			"created while held",
			"watch mon_WAITERBASE0001",
		]);
	});
});

it("shutdown diagnostics retain a pending restore and its completion outcome (#4724)", async () => {
	const diagnostics = new ShutdownDiagnostics();
	const generation = {};
	diagnostics.register(generation);
	const restore = Promise.withResolvers<void>();
	const state = diagnostics.persistence({
		keeper: null,
		restoreInFlight: restore.promise,
		manifestWriter: null,
		lease: null,
	});
	let observed: Promise<void> | undefined;
	const shutdown = diagnostics.shutdown(generation, () => {
		observed = state.restoreInFlight;
		return observed;
	});
	const root = join(tmpdir(), "senpi-diagnostics-no-directory");
	const pending = diagnostics.snapshot([generation], root, [{ pid: process.pid }], join(root, "session.lease"));
	expect(pending.generations[0]?.phases).toMatchObject([
		{ phase: "shutdown", status: "pending" },
		{ phase: "restore", status: "pending" },
	]);
	expect(pending.processes).toContainEqual({ pid: process.pid, alive: true });
	restore.resolve();
	await shutdown;
	expect(
		diagnostics.snapshot([generation], root, [], join(root, "session.lease")).generations[0]?.phases,
	).toMatchObject([
		{ phase: "shutdown", status: "fulfilled" },
		{ phase: "restore", status: "fulfilled" },
	]);
});

it.each([
	["observe", false],
	["shutdown", false],
	["observe", true],
	["shutdown", true],
] as const)("shutdown diagnostics preserve rejection reporting: %s, handled=%s (#4724)", async (phase, handled) => {
	const child = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			join(import.meta.dirname, "../fixtures/terminal-restore-shutdown-rejection.ts"),
			phase,
			String(handled),
		],
		{ stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
	);
	const closed = once(child, "close");
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	const [code, signal] = await closed;
	expect(signal, stderr).toBeNull();
	expect(code, stderr).toBe(0);
	const report = JSON.parse(stdout);
	expect(report.unhandled).toEqual(handled ? [] : [true]);
	expect(report.caught).toBe(handled);
	expect(report.phases).toEqual(
		phase === "observe"
			? [
					{ phase: "shutdown", status: "fulfilled" },
					{ phase: "restore", status: "rejected" },
				]
			: [{ phase: "shutdown", status: "rejected" }],
	);
});

it.runIf(process.platform !== "win32")(
	"shutdown diagnostics report fixture lease and socket paths (#4724)",
	async () => {
		// Match the Unix socket fixtures: inherited TMPDIR may exceed sun_path by itself.
		const root = mkdtempSync(join("/tmp", "senpi-shutdown-diag-"));
		const lease = join(root, "session.lease");
		const socket = join(root, "watch.sock");
		writeFileSync(lease, "{}");
		const server = createServer();
		const listening = once(server, "listening");
		server.listen(socket);
		try {
			await listening;
			const snapshot = new ShutdownDiagnostics().snapshot([], root, [], lease);
			expect(snapshot.leasePaths).toContainEqual({ path: lease, exists: true });
			expect(snapshot.socketPaths).toEqual([socket]);
		} finally {
			const closed = once(server, "close");
			server.close();
			await closed;
			rmSync(root, { recursive: true, force: true });
		}
	},
);
