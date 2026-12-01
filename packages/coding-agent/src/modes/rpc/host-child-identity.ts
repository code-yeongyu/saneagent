/**
 * Whether the supervisor's host child pid still names THAT child (senpi#7525). A missed exit event proves nothing
 * about the pid: the runtime may already have reaped the child, and the number may name another process. So every
 * signal the supervisor sends its child, and every verdict that the child is gone, rests on one fresh observation:
 * - `ours`: the pid's parent is this supervisor, it is not an exited (zombie) process, and its start matches the
 *   baseline (Linux `/proc` start ticks; elsewhere `ps lstart`);
 * - `gone`: no such pid, a zombie, another parent, or another start - the child has exited;
 * - `unknown`: the observation itself failed - never a reason to signal, never death.
 * The baseline is this object's own: read at spawn, never taken from a metadata file whose write can fail. A start
 * not read yet is read live by the next check: a live, non-zombie process whose parent is this supervisor is its
 * child, so that live read is the baseline from then on and the check answers `ours`. An ordinary stop of a live
 * child therefore always reaches it (senpi#7525 delta review). Node has no pidfd, so parent plus start time is the
 * identity; the probe is bounded and spawns nothing on Linux.
 *
 * The same observation is what `host status` publishes as a generation's `host { pid, osStart }` (`observeProcess`).
 */
import { type ChildProcess, execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Readable, type Writable } from "node:stream";
import { processIsLive, processStartTimeMs, sameProcessStartMs } from "../../utils/process-identity.ts";
import { readProcessStartTicks } from "../../utils/process-start-identity.ts";
import { childLivenessRecheckMs } from "./host-stop-intent.ts";
import { errorMessage, supervisorLog } from "./host-supervisor-log.ts";

export type ChildPresence = "ours" | "gone" | "unknown";

/** One OS observation of a pid: its parent and its start, or why there is none. */
export type ProcessObservation =
	| { readonly kind: "present"; readonly ppid: number; readonly osStart: string }
	| { readonly kind: "gone" }
	| { readonly kind: "unknown" };

/** What every signal to the host child, and every verdict that it is gone, is decided by. */
export interface ChildPresenceProbe {
	readonly pid: number | undefined;
	presence(): Promise<ChildPresence>;
}

/** Bound on one `ps` snapshot: an unanswered probe is `unknown`, never a wait the watchdog parks on. */
const PS_PROBE_TIMEOUT_MS = 2_000;

export class HostChildIdentity implements ChildPresenceProbe {
	readonly pid: number | undefined;
	private readonly platform: NodeJS.Platform;
	/** The child's `osStart` (`observeProcess`) as first observed: at spawn on Linux, by the first ps snapshot elsewhere. */
	private baseline: string | undefined;

	/** Constructed right after spawn, while the pid can only be this child: it is not reaped before the loop turns. */
	constructor(pid: number | undefined, platform: NodeJS.Platform = process.platform) {
		this.pid = pid;
		this.platform = platform;
		if (pid === undefined) return;
		if (platform === "linux") this.baseline = readProcessStartTicks(pid);
		// The ps snapshot at spawn; a failed one leaves the baseline to the next check's live read.
		else if (platform !== "win32") void this.presence();
	}

	async presence(): Promise<ChildPresence> {
		const { pid } = this;
		if (pid === undefined) return "gone";
		if (this.platform === "win32") return processIsLive(pid) ? "ours" : "gone";
		const seen = this.platform === "linux" ? procObservation(pid) : await psObservation(pid);
		if (seen.kind !== "present") return seen.kind;
		if (seen.ppid !== process.pid) return "gone";
		return this.sameStart(seen.osStart);
	}

	/**
	 * This child's `osStart`, proven by a live observation that the pid still names it; `undefined` when that cannot be
	 * proven now (gone, unreadable, or Windows, which has no comparable start clock here).
	 */
	async osStart(): Promise<string | undefined> {
		return (await this.presence()) === "ours" ? this.baseline : undefined;
	}

	private sameStart(observed: string): ChildPresence {
		if (this.platform === "linux") {
			this.baseline ??= observed;
			return observed === this.baseline ? "ours" : "gone";
		}
		const observedMs = lstartMs(observed);
		if (observedMs === undefined) return "unknown";
		this.baseline ??= observed;
		const baselineMs = lstartMs(this.baseline);
		return baselineMs !== undefined && sameProcessStartMs(baselineMs, observedMs) ? "ours" : "gone";
	}
}

/**
 * One bounded, non-blocking observation of `pid`. `osStart` is the platform's own start clock, the value `host status`
 * publishes for a generation's host child: on Linux field 22 of `/proc/<pid>/stat` (start time in clock ticks since
 * boot) as a decimal string; elsewhere (macOS) `ps -o lstart= -p <pid>` under `LC_ALL=C LANG=C TZ=UTC`, whitespace
 * collapsed to single spaces. `gone`: no such pid, or an exited, unreaped (zombie) process. `unknown`: the read failed,
 * or Windows.
 */
export async function observeProcess(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): Promise<ProcessObservation> {
	if (platform === "win32") return { kind: "unknown" };
	if (platform !== "linux") return psObservation(pid);
	try {
		return parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"));
	} catch (cause) {
		return procReadFailure(cause);
	}
}

/** The supervisor's own probe of its child stays one synchronous read: it spawns nothing and never yields mid-check. */
function procObservation(pid: number): ProcessObservation {
	try {
		return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch (cause) {
		return procReadFailure(cause);
	}
}

function procReadFailure(cause: unknown): ProcessObservation {
	return cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? { kind: "gone" } : { kind: "unknown" };
}

function parseProcStat(stat: string): ProcessObservation {
	// The command name (field 2) may hold spaces and parentheses; fields resume after its last ")".
	const [state, ppid, ...rest] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	if (state === "Z" || state === "X") return { kind: "gone" };
	const ticks = rest[17];
	if (ticks === undefined || !/^\d+$/.test(ticks)) return { kind: "unknown" };
	return { kind: "present", ppid: Number(ppid), osStart: ticks };
}

function psObservation(pid: number): Promise<ProcessObservation> {
	return new Promise((resolve) => {
		execFile(
			"ps",
			["-o", "ppid=,stat=,lstart=", "-p", String(pid)],
			{ timeout: PS_PROBE_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" } },
			(error, stdout) => {
				// ps exits 1 for a pid it does not know; any other failure answers nothing.
				if (error) return resolve("code" in error && error.code === 1 ? { kind: "gone" } : { kind: "unknown" });
				const [ppid, state, ...start] = stdout.trim().split(/\s+/);
				if (state === undefined || state.startsWith("Z")) return resolve({ kind: "gone" });
				if (start.length === 0) return resolve({ kind: "unknown" });
				resolve({ kind: "present", ppid: Number(ppid), osStart: start.join(" ") });
			},
		).once("error", () => resolve({ kind: "unknown" }));
	});
}

function lstartMs(osStart: string): number | undefined {
	return processStartTimeMs(`${osStart} UTC`);
}

/** Signals only a pid proven to be this live child; anything else is answered by the observation that refused it. */
export async function signalProvenChild(
	child: ChildProcess,
	probe: ChildPresenceProbe,
	signal: NodeJS.Signals,
): Promise<ChildPresence> {
	if (childExited(child)) return "gone";
	const presence = await probe.presence();
	if (childExited(child)) return "gone";
	if (presence !== "ours" || probe.pid === undefined) {
		supervisorLog(
			`host child pid ${probe.pid ?? "unknown"} is not provably this child (${presence}); not sending ${signal}`,
		);
		return presence;
	}
	try {
		process.kill(probe.pid, signal);
	} catch (cause) {
		supervisorLog(`could not send ${signal} to host child pid ${probe.pid}: ${errorMessage(cause)}`);
	}
	return "ours";
}

function childExited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

/**
 * POSIX: the host child gone although its exit was never observed (oh-my-openagent#14725) - a child nobody reaped, a
 * zombie under a supervisor that ran for days. Nothing else ends that generation: the idle ticker and the owner check
 * stand down while draining, and the supervisor keeps the public socket, accepting every client and fresh bind and
 * serving none. So the child's identity is re-checked every `childLivenessRecheckMs()`, and at once when the
 * lifetime slot reports EOF. That EOF only prompts a check: a launcher can drop the slot from a healthy host, and a
 * descendant can keep it open past a dead one. Two `gone` observations in a row, with no exit observed and no
 * shutdown begun after either, run `onGone`; an exit that lands in between keeps its own verdict.
 */
export function watchChildLiveness(options: {
	readonly child: ChildProcess;
	readonly identity: ChildPresenceProbe;
	readonly lifetime: Readable | Writable | null | undefined;
	readonly settled: () => boolean;
	readonly onGone: () => void;
}): () => void {
	const { child, identity, lifetime, settled, onGone } = options;
	if (process.platform === "win32") return () => {};
	const recheckMs = childLivenessRecheckMs();
	const ended = () => settled() || childExited(child);
	let stopped = false;
	let checking = false;
	let suspect = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const arm = (): void => {
		clearTimeout(timer);
		if (stopped || ended()) return;
		timer = setTimeout(() => void check(false), recheckMs);
		timer.unref?.();
	};
	const check = async (lifetimeClosed: boolean): Promise<void> => {
		if (stopped || checking || ended()) return;
		checking = true;
		try {
			const presence = await identity.presence();
			if (stopped || ended()) return;
			if (presence !== "gone") {
				suspect = false;
				if (lifetimeClosed)
					supervisorLog(
						`host child pid ${identity.pid ?? "unknown"} closed its lifetime pipe but is still running; re-checking it every ${recheckMs}ms`,
					);
				return;
			}
			if (!suspect) {
				suspect = true;
				supervisorLog(
					`host child pid ${identity.pid ?? "unknown"} is gone but its exit was not observed; confirming`,
				);
				return;
			}
			stopped = true;
			onGone();
		} finally {
			checking = false;
			arm();
		}
	};
	// The supervisor's end of the socket pair is readable, and nothing is ever written to it.
	if (lifetime instanceof Readable) {
		lifetime.once("end", () => void check(true));
		lifetime.resume();
	}
	arm();
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}
