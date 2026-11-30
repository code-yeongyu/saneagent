import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { getAgentDir } from "../../config.ts";
import { processIsLive, readProcessStartTime } from "../../utils/process-identity.ts";
import {
	createDaemonDirectories,
	createHostDaemonPaths,
	ensureEndpointIdentity,
	generationPaths,
	type HostDaemonPaths,
	sameEndpoint,
} from "./host-daemon-paths.ts";
import {
	clearHostRegistration,
	type RegisteredHost,
	readHostRegistration,
	writtenByThisProcess,
} from "./host-daemon-registration.ts";
import { claimHostOwner } from "./host-daemon-state.ts";
import { HostEnsureRefusedError } from "./host-decision.ts";
import { decideEnsureAction as decide } from "./host-ensure-client.ts";
import { unregisteredEndpointHeld } from "./host-ensure-liveness.ts";
import { hostEnsureLockOptions, hostEnsureLockTarget } from "./host-ensure-lock.ts";
import {
	EXISTING_HOST_PROBE_TIMEOUT_MS,
	replaceUnresponsiveGeneration,
	upgradeGeneration,
} from "./host-ensure-handoff.ts";
import { startHost } from "./host-ensure-start.ts";
import { readStopIntent } from "./host-stop-intent.ts";
import { delay, matchesPidFileOrUnknown, resolvePidFileOwnership, STOP_WAIT_BUDGET_MS } from "./host-ensure-stop.ts";
import type { EnsuredHost, EnsureHostOptions } from "./host-ensure-types.ts";
import { settleUnansweredGeneration } from "./host-ensure-unanswered.ts";
import { scheduleOpportunisticHostGc } from "./host-gc-pass.ts";
import { reapOrphanedBindAliases } from "./host-bind-alias-reaper.ts";
import { reapOrphanedInternalHostDirs } from "./host-internal-dir-reaper.ts";
import { retireIdleLegacyHost } from "./host-legacy.ts";
import type { HostColdStart, HostLifecyclePolicyInput } from "./host-lifecycle.ts";
import { holdProtocolInfo } from "./host-probe.ts";
import { childStalledStopMaxMs, hostChildAlive } from "./host-stalled-evidence.ts";
import { ensureLockWaitDetail, startupEnvelope } from "./host-startup-policy.ts";
import { acquireOwnershipSafeLock, isBusy } from "./ownership-safe-lock.ts";
import { rpcKeyRoot, withRpcKeyRoot } from "./rpc-auth-client.ts";

export {
	createHostDaemonPaths,
	daemonDirectoryName,
	type HostDaemonPaths,
	HostDaemonStateError,
	type HostGenerationPaths,
} from "./host-daemon-paths.ts";
export { hostEnsureLockTarget } from "./host-ensure-lock.ts";
export type { EnsuredHost, EnsureHostOptions, HostUpgradePolicy } from "./host-ensure-types.ts";
export { defaultHostLaunch, PINNED_HOST_CLIENT_CAPABILITIES } from "./host-launch.ts";
export { type ProbeHostOptions, probeHost } from "./host-probe.ts";
export type { HostColdStart, HostLifecyclePolicyInput };

export async function ensureHost(options: EnsureHostOptions): Promise<EnsuredHost> {
	return withRpcKeyRoot(rpcKeyRoot(options, options.agentDir), () => ensureHostInKeyRoot(options));
}

async function ensureHostInKeyRoot(options: EnsureHostOptions): Promise<EnsuredHost> {
	const socket = normalizeSocketPath(options.socket);
	const paths = createHostDaemonPaths({ socket, ...(options.agentDir ? { agentDir: options.agentDir } : {}) });
	await createDaemonDirectories(paths);
	// The public socket is the shared resource; agent directories are not a
	// sufficient lock scope when two installations target the same endpoint.
	const lockTarget = hostEnsureLockTarget(socket);
	await mkdir(dirname(lockTarget), { recursive: true });
	await writeFile(lockTarget, "", { flag: "a", mode: 0o600 });
	// Opportunistic GC of other installs' leftovers stays OUTSIDE the endpoint lock.
	// Its cost scales with the whole tmpdir and, on win32, adds a ~1s process probe per
	// candidate; inside the critical section that inflated the hold for every concurrent
	// ensureHost until a waiter exhausted its budget and surfaced a raw "database is
	// locked". Its own guards (60s age, dead owner pid) already make it safe unlocked; so do the bind-alias
	// reaper's (60s age, this user's 0700 directory, its bind directory gone).
	await Promise.all([reapOrphanedInternalHostDirs([paths.dir]), reapOrphanedBindAliases()]);
	// A lock waiter must outlast the longest critical section one compliant holder can run: W, derived from
	// the resolved child-stall setting once per operation (senpi#4602, `startupEnvelope`). Each SQLite busy
	// wait stays short because it blocks the event loop; W is the cumulative budget. Exhausting it is
	// reported as the ensure-lock expiry, never as a raw "database is locked", and starts nothing.
	const { lockWait } = startupEnvelope(childStalledStopMaxMs());
	const release = await acquireOwnershipSafeLock(`${lockTarget}.lock`, hostEnsureLockOptions(lockWait)).catch(
		(error: unknown) => {
			throw isBusy(error) ? new Error(ensureLockWaitDetail(lockWait), { cause: error }) : error;
		},
	);
	let ensured: EnsuredHost;
	try {
		await options._test?.afterLockAcquired?.();
		ensured = await ensureHostLocked(paths, socket, options);
	} finally {
		await release();
	}
	// Off the awaited path and outside the lock: the caller gets its host first, then dead endpoint
	// records under this agent dir are reaped in the background on `host gc`'s own evidence.
	scheduleOpportunisticHostGc({ agentDir: options.agentDir ?? getAgentDir(), exclude: socket });
	return ensured;
}

async function ensureHostLocked(
	paths: HostDaemonPaths,
	socket: string,
	options: EnsureHostOptions,
	stopDeadline = Date.now() + Math.min(options.stoppingTimeoutMs ?? STOP_WAIT_BUDGET_MS, STOP_WAIT_BUDGET_MS),
): Promise<EnsuredHost> {
	// Under the lock, so a torn or foreign `endpoint.json` is repaired rather than left unaddressable.
	await ensureEndpointIdentity(paths, socket, { repair: true });
	const testOptions = options._test;
	const registered = await readHostRegistration(paths);
	// A record naming ANOTHER endpoint is not about this ensure's host. The per-socket directory
	// makes that structural, and the field stays as the second guard for a directory that was
	// somehow reused: a second socket must never read the first socket's daemon as its own.
	const registeredHere = registersSocket(registered, socket);
	if (
		registeredHere &&
		registered &&
		!processIsLive(registered.record.pid) &&
		(await hostChildAlive(generationPaths(paths, registered.instanceId)))
	)
		throw new HostEnsureRefusedError(socket, "host_stalled", undefined);
	// A reusable host is held from the connection that proved it compatible, never re-probed later.
	const held = await holdProtocolInfo(
		socket,
		testOptions?.existingHostProbeTimeoutMs ?? EXISTING_HOST_PROBE_TIMEOUT_MS,
	);
	const protocol = held?.info;
	if (protocol?.lifecycle === "stopping") {
		held?.hold.release();
		// A typed stop is not permission to signal or overwrite a foreign generation.
		// Wait for BOTH identities to be gone, then re-run discovery under this lock.
		if (!registeredHere || !registered || registered.instanceId !== protocol.instanceId)
			throw new HostEnsureRefusedError(socket, "host_stopping", protocol, "no matching registered generation");
		const generation = generationPaths(paths, registered.instanceId);
		// A generation that is about to exit is waited for briefly, so a stop followed by a start still starts. One
		// still draining (a stop during a running turn) is refused at once, never waited out under this lock: the
		// caller hears `host_stopping` with what is left of the stop's budget and asks again (senpi#7811).
		const graceDeadline = Math.min(stopDeadline, Date.now() + (testOptions?.stoppingGraceMs ?? STOPPING_GRACE_MS));
		for (;;) {
			if (
				(await resolvePidFileOwnership(registered.record, testOptions?.readProcessStartTime)) === "gone" &&
				!(await hostChildAlive(generation))
			)
				return ensureHostLocked(paths, socket, options, stopDeadline);
			const remaining = graceDeadline - Date.now();
			if (remaining <= 0) {
				const left = await stoppingBudgetLeft(generation, STOP_WAIT_BUDGET_MS);
				throw new HostEnsureRefusedError(
					socket,
					"host_stopping",
					protocol,
					`still stopping; up to ${Math.ceil(left / 1000)}s of its stop budget left, ask again when it has exited`,
					undefined,
					left,
				);
			}
			await delay(Math.min(50, remaining));
		}
	}
	if (protocol?.lifecycle === "unresponsive") {
		held?.hold.release();
		return replaceUnresponsiveGeneration(paths, socket, options, protocol, registeredHere ? registered : undefined);
	}
	const startedByUs =
		registeredHere && (await writtenByThisProcess(registered?.writer, testOptions?.readProcessStartTime));
	const attachedPid = registeredHere ? (registered?.record.pid ?? 0) : 0;
	const decision = decide(options, startedByUs, protocol);
	if (options.owner && held && (decision.action === "reuse" || decision.action === "handoff")) {
		try {
			if (!registeredHere || !registered || registered.instanceId !== held.info.instanceId)
				throw new Error("RPC host has no matching registered owner-lifetime generation");
			await claimHostOwner(generationPaths(paths, registered.instanceId).dir);
		} catch (cause) {
			held.hold.release();
			throw cause;
		}
	}
	if (decision.action === "reuse" && held) {
		// A compatible socket is attachable even when another client surface
		// started it. Only hosts we spawned are eligible for lifecycle management.
		return { pid: attachedPid, socket, reused: true, release: held.hold.release };
	}
	held?.hold.release();
	switch (decision.action) {
		case "reuse":
			throw new Error(`host at ${socket} was reused without answering its probe`);
		case "refuse":
			throw new HostEnsureRefusedError(socket, decision.reason, protocol);
		case "handoff":
			try {
				return await upgradeGeneration(paths, socket, options, attachedPid);
			} catch (cause) {
				if (cause instanceof HostEnsureRefusedError && cause.reason === "host_stopping")
					return ensureHostLocked(paths, socket, options, stopDeadline);
				throw cause;
			}
		case "start":
			break;
		default:
			return assertNever(decision);
	}
	const probe = testOptions?.readProcessStartTime ?? readProcessStartTime;
	const pidMatches = registeredHere && registered ? await matchesPidFileOrUnknown(registered.record, probe) : false;
	// The generation this start leaves RUNNING beside the new one, when there is one.
	let stranded: RegisteredHost | undefined;
	if (registered && pidMatches)
		stranded = await settleUnansweredGeneration({ paths, socket, registered, protocol, startedByUs, options });
	// A host from before this layout registered itself in the FLAT directory. Its files are another
	// process's state: never read as ours, never removed. While it is alive this ensure never starts
	// beside it: an idle one is drained and waited out (#2423), a busy or unprovable one is refused.
	const legacyRefusal = await retireIdleLegacyHost(paths, probe, testOptions?.stopTimeoutMs);
	if (legacyRefusal !== undefined) throw new HostEnsureRefusedError(socket, "legacy_host", protocol, legacyRefusal);
	if (stranded !== undefined) return startHost(paths, socket, options, stranded.generation + 1);
	// Something no registration names still ACCEPTS at the public path and did not answer the probe.
	// A start can only lose the bind ("address already in use") and exit without a reason, and the
	// holder is not ours to remove (I1): refuse with the reason instead. A stale entry nobody listens
	// behind reads as free here, so the start below still replaces it.
	if (await unregisteredEndpointHeld(socket))
		throw new HostEnsureRefusedError(
			socket,
			"endpoint_occupied",
			protocol,
			"no host registration names this socket and its listener did not answer get_protocol_info",
		);
	if (registeredHere) await clearHostRegistration(paths);
	return startHost(paths, socket, options);
}

/** How long an ensure waits for a stopping generation to exit before it refuses with `host_stopping`. */
const STOPPING_GRACE_MS = 2_000;

/** How long is left of a stopping generation's budget, from its recorded stop intent; the whole budget without one. */
async function stoppingBudgetLeft(generation: ReturnType<typeof generationPaths>, budgetMs: number): Promise<number> {
	const intent = await readStopIntent(generation).catch(() => undefined);
	const started = intent === undefined ? Number.NaN : Date.parse(intent.at);
	return Number.isFinite(started) ? Math.max(0, started + budgetMs - Date.now()) : budgetMs;
}

/** Whether a registration is about this endpoint. A record written before the field existed is. */
function registersSocket(registered: RegisteredHost | undefined, socket: string): boolean {
	if (registered === undefined) return false;
	return registered.socket === undefined || sameEndpoint(registered.socket, socket);
}

function normalizeSocketPath(value: string): string {
	if (value.startsWith("unix://")) return value.slice("unix://".length);
	return value;
}

function assertNever(value: never): never {
	throw new Error(`unreachable host decision: ${JSON.stringify(value)}`);
}
