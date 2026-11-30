/**
 * HOW the supervisor ends its generation: the single-flight teardown, the child stop, and the order
 * that keeps the record of the child's end ahead of the release of the directory it cites. Split out
 * of `host-lifecycle.ts`, which keeps the supervisor's orchestration (senpi#2566).
 */
import type { ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import type { Server } from "node:net";
import type { HostAdmission } from "./host-admission.ts";
import { type ChildPresence, type ChildPresenceProbe, signalProvenChild } from "./host-child-identity.ts";
import type { HostStopSender } from "./host-crash-record.ts";
import type { HostDaemonPaths, HostGenerationPaths } from "./host-daemon-paths.ts";
import { releaseGeneration } from "./host-daemon-registration.ts";
import type { SupervisorActivity } from "./host-lifecycle-activity.ts";
import type { SupervisorDrain } from "./host-lifecycle-drain.ts";
import { closeServer } from "./host-lifecycle-proxy.ts";
import { waitOutStalledChild } from "./host-lifecycle-stall-wait.ts";
import {
	CHILD_KILL_EXIT_TIMEOUT_MS,
	CHILD_STOP_TIMEOUT_MS,
	layeredSupervisorIntent,
	readStopIntent,
	writeStopIntent,
} from "./host-stop-intent.ts";
import { describeSupervisorShutdown, publishHostShutdownReason } from "./host-shutdown-reason.ts";
import { errorMessage, supervisorLog, writeStderrLine } from "./host-supervisor-log.ts";
import type { RpcPublicEndpoint } from "./rpc-public-key.ts";
import { closeShieldedEndpoint, unlinkOwnedEndpoint } from "./host-endpoint-owner.ts";
import type { SocketFileIdentity } from "./socket-ownership.ts";

/** Win32 named-pipe shutdown can leave supervisor handles live after close starts. */
const WINDOWS_SUPERVISOR_SHUTDOWN_HARD_EXIT_MS = 2_000;

export interface SupervisorState {
	shuttingDown: boolean;
	shutdownReason: string | undefined;
	/** Settles once the child's end is on record; replaced the moment the child exits. */
	childExitRecorded: Promise<void>;
	/** Startup may still publish ownership files after the public listener became reachable. */
	startupComplete: PromiseLike<void>;
	publicSocketOwned: boolean;
	publicSocketIdentity: SocketFileIdentity | undefined;
	/** Another generation's entry replaced the public socket this one bound: its registration is the replacer's now. */
	endpointReplaced: boolean;
	/** The child's pid no longer names it although no exit was observed: it is never signalled again (senpi#7525). */
	childGone: boolean;
}

export interface SupervisorShutdown {
	readonly paths: HostDaemonPaths;
	readonly generation: HostGenerationPaths;
	readonly instanceId: string;
	readonly publicSocket: string;
	readonly server: Server;
	readonly internalDir: string | undefined;
	readonly child: ChildProcess;
	/** Proves the child's pid before every signal (senpi#7525). */
	readonly identity: ChildPresenceProbe;
	readonly activity: SupervisorActivity;
	readonly drain: SupervisorDrain;
	readonly admission: HostAdmission;
	readonly state: SupervisorState;
	readonly publicEndpoint?: RpcPublicEndpoint;
	/** Stops the idle ticker, the supersession watch and the win32 identity watchdog. */
	readonly stopWatchers: () => void;
}

export function supervisorSender(instanceId: string): HostStopSender {
	return { pid: process.pid, kind: "supervisor", generation: instanceId };
}

function childExited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

export async function performShutdown(context: SupervisorShutdown, reason: string, exitCode: number): Promise<never> {
	const { state, child } = context;
	const draining = context.drain.active;
	state.shuttingDown = true;
	state.shutdownReason = reason;
	// senpi#7806: on record for the embedder before any teardown step can fail or exit. Only a signal reads the intent.
	const intent = reason.startsWith("signal:")
		? await readStopIntent(context.generation).catch(() => undefined)
		: undefined;
	publishHostShutdownReason(describeSupervisorShutdown(reason, exitCode, { draining, intent, pid: process.pid }));
	context.admission.stop();
	let childStopStarted = false;
	let hardExit: ReturnType<typeof setTimeout> | undefined;
	try {
		context.drain.stop();
		writeStderrLine(`senpi rpc host supervisor: ${reason} shutdown`);
		// No fallible socket/metadata cleanup may bypass the child's observed exit.
		childStopStarted = true;
		await stopChild(context, reason);
		await state.childExitRecorded;
		// The startup caller reports its failure; this join only waits until its writes have stopped.
		await state.startupComplete.then(undefined, () => {});
		context.stopWatchers();
		await context.admission.flush();
		context.activity.clients.destroyAll();
		if (process.platform === "win32")
			hardExit = setTimeout(() => process.exit(exitCode), WINDOWS_SUPERVISOR_SHUTDOWN_HARD_EXIT_MS);
		// libuv unlinks the bound NAME when the listening handle closes - which would delete a newer
		// host's entry renamed over this path. Shield the current entry for the close, then let the
		// ownership check decide. A drained supervisor already stopped accepting. Both run under the endpoint's
		// mutation fence and re-read its owner token, so neither can land over a successor's adoption (senpi#4602).
		if (!context.drain.active) await closeShieldedEndpoint(context.publicSocket, () => closeServer(context.server));
		if (context.internalDir) await rm(context.internalDir, { recursive: true, force: true });
		context.activity.stopObserver();
		if (state.publicSocketOwned && process.platform !== "win32") {
			// Ownership-checked: after a takeover a newer host may have published a fresh entry here.
			await unlinkOwnedEndpoint(context.publicSocket, state.publicSocketIdentity, context.instanceId, supervisorLog);
		}
		// After a handoff the pointer describes the SUCCESSOR, so this drops only the generation
		// directory of the process that is leaving, and the pointer only while it still names it. A
		// generation whose socket was taken over leaves the pointer and settings to the replacer (#2536).
		await releaseGeneration(context.paths, {
			instanceId: context.instanceId,
			pid: process.pid,
			superseded: state.endpointReplaced,
		});
	} catch (cause) {
		// In particular, an unobserved child exit leaves its generation, pointer and settings intact.
		supervisorLog(`shutdown failed for host child pid ${child.pid ?? "unknown"}: ${errorMessage(cause)}`);
		exitCode = 1;
		try {
			if (!childStopStarted) await reapChildAfterFailure(context);
			await state.childExitRecorded;
		} catch (reapCause) {
			supervisorLog(
				`shutdown recovery failed for host child pid ${child.pid ?? "unknown"}: ${errorMessage(reapCause)}`,
			);
		}
	} finally {
		await context.publicEndpoint?.dispose().catch((cause: unknown) => {
			supervisorLog(`endpoint key cleanup failed: ${errorMessage(cause)}`);
		});
		if (hardExit) clearTimeout(hardExit);
		// Windows named-pipe handles can outlive their JavaScript wrappers, so cleanup failure must
		// never leave the supervisor resident or the host orphaned.
		process.exit(exitCode);
	}
}

/**
 * SIGTERM, then SIGKILL after `CHILD_STOP_TIMEOUT_MS` - or, for a child that is alive but stalled, after
 * the bounded stall wait. The intent is on record BEFORE the signal, layered over any outer sender's
 * intent for this generation so the record names who started it, and names a stall-wait escalation.
 * Every signal goes only to a pid proven to be this live child; a child proven gone ends the stop with no
 * signal at all, its exit unobserved (senpi#7525).
 */
async function stopChild(context: SupervisorShutdown, reason: string): Promise<void> {
	const { child, generation, identity } = context;
	const pid = child.pid;
	if (childEnded(context) || pid === undefined) return;
	let termAttempted = false;
	let killAttempted = false;
	try {
		if (provenGone(context, await identity.presence())) return;
		const outer = await readStopIntent(generation).catch((cause) => {
			supervisorLog(`cannot read child stop intent: ${errorMessage(cause)}`);
			return undefined;
		});
		const at = new Date().toISOString();
		const intent = layeredSupervisorIntent(outer, supervisorSender(context.instanceId), {
			targetPid: pid,
			reason,
			at,
		});
		await writeStopIntent(generation, intent, supervisorLog);
		const signalledAt = Date.now();
		termAttempted = true;
		if (provenGone(context, await signalProvenChild(child, identity, "SIGTERM"))) return;
		if (await waitForChildExit(child, CHILD_STOP_TIMEOUT_MS)) return;
		// An owner's stop wants the turn ended: it does not wait out a stalled child (senpi#7811).
		const stallWaitMs =
			intent.immediate === true
				? 0
				: await waitOutStalledChild({
						child,
						generation,
						signalledAt,
						waitForExit: waitForChildExit,
					});
		if (childExited(child)) return;
		if (stallWaitMs > 0) {
			const escalated = { ...intent, reason: `${intent.reason}; escalated_after_stall_wait=${stallWaitMs}` };
			await writeStopIntent(generation, escalated, supervisorLog);
		}
		killAttempted = true;
		if (provenGone(context, await signalProvenChild(child, identity, "SIGKILL"))) return;
		// SIGKILL cannot be ignored; the bound is only a circuit breaker for an uninterruptible kernel wait.
		if (!(await waitForChildExit(child, CHILD_KILL_EXIT_TIMEOUT_MS)))
			throw new Error(`host child pid ${pid} exit unobserved ${CHILD_KILL_EXIT_TIMEOUT_MS}ms after SIGKILL`);
	} catch (cause) {
		// Metadata/watch failures must not leave a child behind. A fired exit breaker is already
		// the final bound: never restart it or enlarge the normal caller's shutdown budget.
		if (!killAttempted) {
			try {
				await reapChildAfterFailure(context, termAttempted);
			} catch (reapCause) {
				// Log only the recovery error here: performShutdown logs the original
				// failure once when this rethrow reaches it, so logging it here too
				// would print the same line twice (#6144 review).
				supervisorLog(
					`shutdown recovery failed for host child pid ${pid ?? "unknown"}: ${errorMessage(reapCause)}`,
				);
			}
		}
		throw cause;
	}
}

function childEnded(context: SupervisorShutdown): boolean {
	return childExited(context.child) || context.state.childGone;
}

/** A `gone` observation ends the stop: nothing is left to signal, and the pid may already name another process. */
function provenGone(context: SupervisorShutdown, presence: ChildPresence): boolean {
	if (childExited(context.child)) return true;
	if (presence !== "gone") return false;
	context.state.childGone = true;
	supervisorLog(
		`host child pid ${context.child.pid ?? "unknown"} is gone and its exit was never observed; sending no signal`,
	);
	return true;
}

async function reapChildAfterFailure(context: SupervisorShutdown, termAttempted = false): Promise<void> {
	const { child, identity } = context;
	const pid = child.pid;
	if (childEnded(context) || pid === undefined) return;
	if (!termAttempted) {
		if (provenGone(context, await signalProvenChild(child, identity, "SIGTERM"))) return;
		if (await waitForChildExit(child, CHILD_STOP_TIMEOUT_MS)) return;
	}
	if (provenGone(context, await signalProvenChild(child, identity, "SIGKILL"))) return;
	if (!(await waitForChildExit(child, CHILD_KILL_EXIT_TIMEOUT_MS)))
		throw new Error(`host child pid ${pid} exit unobserved ${CHILD_KILL_EXIT_TIMEOUT_MS}ms after recovery SIGKILL`);
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
	if (childExited(child)) return Promise.resolve(true);
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			child.off("exit", onExit);
			resolve(false);
		}, timeoutMs);
		const onExit = (): void => {
			clearTimeout(timer);
			resolve(true);
		};
		child.once("exit", onExit);
	});
}

/**
 * External stop (ensureHost replacement, tests, QA) must clean up like idle exit; SIGUSR1 is the
 * gentler request - finish what you are doing and leave - that a generation handoff and
 * `stopHost({ drain: true })` both send to a host from before the drain request. It exists on POSIX
 * only: on win32 the drain arrives as a drain request (host-stop-intent.ts), never as a signal.
 */
export function registerSupervisorSignals(
	shutdown: (reason: string, exitCode: number) => Promise<never>,
	drain: () => void,
): void {
	for (const signal of process.platform === "win32" ? (["SIGTERM"] as const) : (["SIGTERM", "SIGHUP"] as const)) {
		process.on(signal, () => {
			void shutdown(`signal:${signal}`, signal === "SIGHUP" ? 129 : 143);
		});
	}
	if (process.platform !== "win32") process.on("SIGUSR1", drain);
}
