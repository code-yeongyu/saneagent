#!/usr/bin/env node
// First: report the coordinated start before the lifecycle graph loads (senpi#4602).
import "./host-startup-beacon.ts";
import "../../private-fds.ts";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, isBundledNode, VERSION } from "../../config.ts";
import { HostAdmission } from "./host-admission.ts";
import { watchChildHealth } from "./host-child-health.ts";
import { HostChildIdentity, watchChildLiveness } from "./host-child-identity.ts";
import { classifyChildExit, noteChildExit } from "./host-child-exit.ts";
import { hostCrashCleanupPaths } from "./host-cleanup-paths.ts";
import { isCliModuleEntry } from "./host-cli-entry.ts";
import {
	createDaemonDirectories,
	createGenerationDirectory,
	createHostDaemonPaths,
	generationPaths,
	HostDaemonStateError,
} from "./host-daemon-paths.ts";
import { makeGenerationDirectory } from "./host-generation-paths.ts";
import { HOST_INSTANCE_ID_ENV } from "./host-identity-env.ts";
import { SupervisorActivity, SupervisorOwner } from "./host-lifecycle-activity.ts";
import {
	drainOnPublicSocketLoss,
	recordDrainOverdue,
	SupervisorDrain,
	watchWin32ChildIdentity,
} from "./host-lifecycle-drain.ts";
import { prepareInternalHop } from "./host-lifecycle-internal-key.ts";
import {
	HOST_CHILD_WATCH_FD,
	loadHostChildTrustHandOff,
	parseSupervisorArgs,
	type SupervisorLaunch,
	spawnHostChild,
} from "./host-lifecycle-launch.ts";
import { resolveHostPolicy } from "./host-lifecycle-policy.ts";
import {
	awaitInternalStartup,
	declareHostChild,
	hostChildReportsStartup,
	hostChildSpawned,
	publishSupervisorEndpoint,
	supervisorPublished,
} from "./host-lifecycle-startup.ts";
import { createPublicProxy, ensurePublicSocketSecret } from "./host-lifecycle-proxy.ts";
import { readSettingsFile, recordChildPid } from "./host-lifecycle-scratch.ts";
import {
	performShutdown,
	registerSupervisorSignals,
	type SupervisorShutdown,
	type SupervisorState,
	supervisorSender,
} from "./host-lifecycle-shutdown.ts";
import { startSupervisorTicker } from "./host-lifecycle-ticker.ts";
import { errorMessage, installHostLogPrefix, writeHostReady, writeStderrLine } from "./host-supervisor-log.ts";
import { RpcPublicEndpoint } from "./rpc-public-key.ts";
import { PUBLIC_SOCKET_IDENTITY_FILE, statSocketIdentity, writeSocketIdentityFile } from "./socket-ownership.ts";

// The exit verdict, the launch surface and the cold-start/idle-exit policy live in their own modules
// (host-child-exit.ts, host-lifecycle-launch.ts, host-lifecycle-policy.ts); they stay exported from
// here so every existing importer keeps resolving them at their original home.
export { classifyChildExit } from "./host-child-exit.ts";
export {
	findInternalSupervisorArgs,
	INTERNAL_SUPERVISOR_FLAG,
	parseSupervisorArgs,
	resolveCliMainPath,
	resolveHostChildLaunch,
	type SupervisorLaunch,
	spawnableChildLaunch,
} from "./host-lifecycle-launch.ts";
export {
	DEFAULT_HANDOFF_GRACE_MS,
	DEFAULT_HOST_IDLE_EXIT_MS,
	HOST_COLD_START_ENV,
	HOST_IDLE_EXIT_MS_ENV,
	type HostActivity,
	type HostColdStart,
	type HostLifecyclePolicy,
	type HostLifecyclePolicyInput,
	IdleExitDecider,
	type IdleExitDecision,
	parseIdleExitMs,
	resolveHostPolicy,
} from "./host-lifecycle-policy.ts";
export { createInternalSocketPath } from "./host-lifecycle-scratch.ts";
export { HOST_CHILD_LISTEN_MS } from "./host-lifecycle-startup.ts";

export async function runHostSupervisor(launch: SupervisorLaunch): Promise<void> {
	const paths = createHostDaemonPaths({ socket: launch.socket, agentDir: launch.agentDir ?? getAgentDir() });
	// Which generation this supervisor is: the ensure that spawned it says so, and a DIRECT launch
	// (the hidden supervisor route, with no ensure behind it) names itself so its child agrees.
	const told = process.env[HOST_INSTANCE_ID_ENV];
	const instanceId = told !== undefined && told.trim() !== "" ? told : randomUUID();
	installHostLogPrefix(instanceId);
	const generation = generationPaths(paths, instanceId);
	// A direct launch registers its own endpoint; an ensured one finds it registered. Neither recreates a collected
	// endpoint directory (senpi#7564): a generation that cannot be made inside a registered endpoint fails startup.
	if (told === undefined || told.trim() === "") await createDaemonDirectories(paths);
	const created = await makeGenerationDirectory(generation).catch((cause: unknown) => {
		throw new HostDaemonStateError(generation.dir, cause);
	});
	let startupRegistered = false;
	await using _generationStartup = {
		async [Symbol.asyncDispose]() {
			// An ensured directory is not ours to discard. Until shutdown owns a new one,
			// every failed startup must remove it, including failures after child spawn.
			if (created && !startupRegistered) {
				await rm(generation.dir, { recursive: true, force: true });
			}
		},
	};
	// A direct launch has no ensure to provision its records before the child can write them.
	await createGenerationDirectory(generation);
	const settings = await readSettingsFile(paths.settingsFile);
	const policy = resolveHostPolicy(settings, process.env);
	const publicSocket = launch.socket;
	const publicEndpoint =
		process.platform === "win32" ? undefined : new RpcPublicEndpoint(launch.agentDir ?? getAgentDir(), publicSocket);
	// A successor generation binds its own name and adopts the public one by rename; an ordinary
	// start binds the public name directly. Everything downstream - the child's environment, the
	// ownership token, the teardown - is expressed in terms of the PUBLIC path either way.
	// Direct-launch contract: the supervisor owns the public secret. ensureHost()
	// writes it before spawning, but the hidden --internal-rpc-host-supervisor route
	// has no such caller, so a fresh profile would otherwise die reading it (#1370).
	// It is provisioned BEFORE the internal hop and the child so a provisioning
	// failure leaves no scratch directory and no host process behind.
	const publicSecret = process.platform === "win32" ? await ensurePublicSocketSecret(publicSocket) : undefined;
	const hop = await prepareInternalHop(paths.dir);
	const { internal, internalSocket, internalSecret, internalKey } = hop;
	const state: SupervisorState = {
		shuttingDown: false,
		shutdownReason: undefined,
		childExitRecorded: Promise.resolve(),
		startupComplete: Promise.resolve(),
		publicSocketOwned: false,
		publicSocketIdentity: undefined,
		endpointReplaced: false,
		childGone: false,
	};
	const owner = new SupervisorOwner(generation.dir);
	const activity = new SupervisorActivity({
		idleExitMs: policy.coldStart === "persistent" ? Number.POSITIVE_INFINITY : policy.idleExitMs,
		internalSocket,
		...hop.transport,
		instanceId,
		settled: () => state.shuttingDown,
		onActivity: () => owner.activity(),
	});
	const watchers: Array<() => void> = [];

	declareHostChild(launch.childCommand);
	const child = spawnHostChild({
		launch,
		reportsStartup: hostChildReportsStartup(launch.childCommand),
		trustHandOff: await loadHostChildTrustHandOff(),
		internalSocket,
		internal,
		...hop.transport,
		supervisorStart: hop.supervisorStart,
		lifetimeFifo: hop.lifetimeFifo,
		daemonDir: paths.dir,
		instanceId,
		cleanupPaths: hostCrashCleanupPaths({
			pointerFile: paths.pointerFile,
			generationPidFile: generation.pidFile,
			settingsFile: paths.settingsFile,
			publicSocket,
			successor: launch.bindSocket !== undefined,
			platform: process.platform,
		}),
		publicSocket,
	});
	const childStartedAt = Date.now();
	// Read before the loop turns: until this process reaps it, the pid can only name this child.
	const identity = new HostChildIdentity(child.pid);
	await hostChildSpawned(child, generation.dir, hop.supervisorStart?.time);
	// Nothing is ever written; the pipe exists purely so its EOF is a reliable
	// death notification. Errors on it must not crash the supervisor.
	child.stdio[HOST_CHILD_WATCH_FD]?.on("error", () => {});
	// An exit nobody observes must still end this generation, without a signal to a pid that is no longer the
	// child (oh-my-openagent#14725, senpi#7525).
	watchers.push(
		watchChildLiveness({
			child,
			identity,
			lifetime: child.stdio[HOST_CHILD_WATCH_FD],
			settled: () => state.shuttingDown,
			onGone: () => {
				state.childGone = true;
				state.childExitRecorded = noteChildExit({
					daemonDir: paths.dir,
					generation,
					instanceId,
					code: null,
					signal: null,
					childStartedAt,
				});
				void state.childExitRecorded.then(() =>
					shutdown("rpc host child is gone and its exit was never observed", 1),
				);
			},
		}),
	);
	// The CHILD's own identity, so a reader can tell "supervisor gone, child still running" apart, and `host status` can
	// name the generation's host child from this spawn handle rather than from anything a process looks like.
	if (child.pid !== undefined)
		void recordChildPid(
			generation.childPidFile,
			child.pid,
			() => child.exitCode === null && child.signalCode === null,
			() => identity.osStart(),
		);
	child.once("exit", (code, signal) => {
		// Recorded BEFORE any shutdown it triggers: `shutdown` ends in `process.exit`. A stop the
		// supervisor is performing itself is recorded too, as the engine stop it is.
		const reason = state.shutdownReason;
		state.childExitRecorded = noteChildExit({
			daemonDir: paths.dir,
			generation,
			instanceId,
			code,
			signal,
			childStartedAt,
			...(state.shuttingDown && reason !== undefined
				? { shutdown: { reason, supervisor: supervisorSender(instanceId) } }
				: {}),
		});
		if (state.shuttingDown || state.childGone) return;
		const verdict = classifyChildExit(code, signal);
		void state.childExitRecorded.then(() => shutdown(verdict.reason, verdict.exitCode));
	});

	const admission = new HostAdmission(
		{ protocolVersion: 1, serverVersion: VERSION, capabilities: [], instanceId },
		(request) => activity.listSessions(request),
	);
	const drain = new SupervisorDrain(
		child,
		() => state.shuttingDown,
		() => admission.stop(),
		{ file: generation.childDrainRequestFile, sender: supervisorSender(instanceId) },
		(drainingForMs) => recordDrainOverdue(paths.dir, instanceId, drainingForMs),
		identity,
		(drainingForMs) => void shutdown(`drain still running after ${drainingForMs}ms: retiring this generation`, 0),
	);
	const server = createPublicProxy({
		internalSocket,
		...hop.transport,
		...(publicSecret ? { publicSecret } : {}),
		...(publicEndpoint ? { publicEndpoint } : {}),
		clients: activity.clients,
		admission,
		onDetach: () => activity.refresh(),
		onAdmit: () => owner.activity(),
		spareHop: true,
	});
	server.once("error", (cause) => {
		if (!state.shuttingDown) void shutdown(`public socket listener failed: ${errorMessage(cause)}`, 1);
	});
	watchers.push(
		startSupervisorTicker({
			idleExitMs: policy.idleExitMs,
			activity,
			owner,
			draining: () => drain.active,
			shuttingDown: () => state.shuttingDown,
			shutdown,
		}),
	);

	const teardown: SupervisorShutdown = {
		paths,
		generation,
		instanceId,
		publicSocket,
		server,
		internalDir: internal.dir,
		child,
		identity,
		activity,
		drain,
		admission,
		state,
		...(publicEndpoint ? { publicEndpoint } : {}),
		stopWatchers: () => {
			for (const stop of watchers.splice(0)) stop();
		},
	};
	let shutdownPromise: Promise<never> | undefined;
	// Single-flight: concurrent triggers (listener error, child exit, signals) must not process.exit
	// mid-cleanup. Late callers park on this promise while the first shutdown finishes and exits.
	function shutdown(reason: string, exitCode: number): Promise<never> {
		shutdownPromise ??= performShutdown(teardown, reason, exitCode);
		return shutdownPromise;
	}

	// Registered before the startup handshake, not after it: the private internal directory already
	// exists, so a SIGTERM arriving during host startup must run the same cleanup instead of Node's
	// default kill, which would leave that directory behind.
	registerSupervisorSignals(shutdown, () => drain.drain());
	startupRegistered = true;
	try {
		// Direct supervisor launches predate owner records and may have no generation settings.
		// Ensured starts create it before spawning and always carry an explicit owner/null record.
		if (launch.ownerFd !== undefined || (await readSettingsFile(generation.settingsFile))) {
			await owner.start(launch.ownerFd);
		}
		await awaitInternalStartup({
			internalSocket,
			internalSecret,
			internalKey,
			openObserver: () => activity.openObserver(),
		});
		if (state.shuttingDown) return;
		// Shutdown stops the child immediately, but joins these writes before removing their directories.
		state.startupComplete = (async () => {
			await publishSupervisorEndpoint({
				launch,
				server,
				publicSecret,
				publicEndpoint,
				generationDir: generation.dir,
				instanceId,
				settings,
				state,
			});
			state.publicSocketIdentity = await statSocketIdentity(publicSocket);
			// The child's crash cleanup compares the public entry against this generation's private token.
			if (state.publicSocketIdentity && internal.dir) {
				await writeSocketIdentityFile(join(internal.dir, PUBLIC_SOCKET_IDENTITY_FILE), state.publicSocketIdentity);
			}
			watchers.push(
				drainOnPublicSocketLoss(
					publicSocket,
					state.publicSocketIdentity,
					() => state.shuttingDown || drain.active,
					drain,
					() => {
						state.endpointReplaced = true;
					},
					{ file: paths.pointerFile, instanceId },
				),
			);
			watchers.push(await drain.acceptRequests(generation));
			watchers.push(watchChildHealth({ internalSocket, ...hop.transport }, admission));
		})();
		await state.startupComplete;
		supervisorPublished();
	} catch (cause) {
		await shutdown(`startup failed: ${errorMessage(cause)}`, 1);
	}
	if (state.shuttingDown) return;
	if (process.platform === "win32") {
		watchers.push(
			await watchWin32ChildIdentity(
				child,
				() => state.shuttingDown,
				() => void shutdown("rpc host child exit observed by identity watchdog", 0),
			),
		);
	}
	writeHostReady(publicSocket, policy.coldStart, policy.idleExitMs);
	await new Promise<never>(() => {});
}

if (!isBundledNode && isCliModuleEntry(import.meta.url)) {
	const launch = parseSupervisorArgs(process.argv.slice(2));
	if (!launch) {
		writeStderrLine("usage: host-lifecycle.ts --socket <path> [host cli args...]");
		process.exit(2);
	}
	void runHostSupervisor(launch);
}
