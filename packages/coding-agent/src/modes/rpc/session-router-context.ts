import { subscriptionLimits } from "../../core/subscription-limits/limit-store.ts";
import { readUnattachedOptOut } from "./session-attachment-gate.ts";

import { ConnectionRoles } from "./connection-roles.ts";
import { compactUpdatesEnabled } from "../../core/engine-socket-flag.ts";
import { ADMISSION_LIMITS, CompactAdmissions } from "./compact-admissions.ts";
import { advertisedCompactCapabilities } from "./compact-negotiation.ts";
import { latestSessionEffect } from "./effect-ledger.ts";
import type { InheritedHandover } from "./host-handover-reopen.ts";
import { DEFAULT_HANDOFF_GRACE_MS } from "./host-lifecycle-policy.ts";

import { PromptAnswerers } from "./prompt-answerer.ts";
import type { PromptPreflight } from "./prompt-preflights.ts";
import type { RpcHostKernelMemory } from "./rpc-types.ts";

import { createRpcSessionBinding, type RpcSessionBinding } from "./session-binding.ts";

import { drainSessionEffects, installSessionEffectSink } from "./session-effect-status.ts";
import type { SessionEventWriter } from "./session-event-writer.ts";

import type { RpcSessionRegistry } from "./session-registry.ts";
import { SessionAttachOrder } from "./session-attach-order.ts";
import { tearDownReleased } from "./session-router-close.ts";
import { routingIdOf } from "./session-router-errors.ts";
import { sweepIdleSessions } from "./session-router-occupancy.ts";
import { followRetainedRecord } from "./session-router-residency.ts";
import type { RpcHostSessionDefaults, RpcSessionIdlePolicy } from "./session-router-types.ts";
import { registryStatusSource } from "./session-status-source.ts";
import { HostParkLedger } from "./host-park-ledger.ts";
import { closePark } from "./session-router-park.ts";
import { PredecessorRoutes } from "./predecessor-routes.ts";
import { hostGeneration } from "./protocol-identity.ts";
import { exitForTelemetryContainment } from "./session-router-telemetry.ts";
export class RouterContext {
	readonly routes = new PredecessorRoutes(this);
	readonly parks = new HostParkLedger((opened) => closePark(this, opened));
	readonly admissions = compactUpdatesEnabled()
		? new CompactAdmissions(ADMISSION_LIMITS, (socketEpoch, admissionId) =>
				this.writer.routesAdmission(socketEpoch, admissionId),
			)
		: undefined;
	readonly bindings = new Map<string, RpcSessionBinding>();

	readonly stopLimitBroadcast: () => void;

	/** Session handles opened by each connection, with one count per attachment. */
	readonly sessionsByConnection = new Map<string, Map<string, number>>();

	/** The client each connection declared with `set_client_info { client_id }` (senpi#6443): two connections of one client share an id. */
	readonly clientIds = new Map<string, string>();

	/** When each connection first attached to each session: relocation asks the earliest offerer (senpi#3994). */
	readonly attachOrder = new SessionAttachOrder();

	/** Opens currently awaiting runtime/binding setup, keyed by connection. */
	readonly opensByConnection = new Map<string, Set<Promise<void>>>();
	/** Every physical open, including a clientless retained-session reopen before its registry row exists. */
	opensInFlight = 0;

	/** Connections whose socket has already been detached. */
	readonly releasedConnections = new Set<string>();

	readonly registry: Pick<
		RpcSessionRegistry,
		| "openSession"
		| "peek"
		| "getForCommand"
		| "beginClose"
		| "close"
		| "closeMarked"
		| "list"
		| "size"
		| "warm"
		| "closeGraceMs"
	> &
		Partial<
			Pick<
				RpcSessionRegistry,
				| "supportsCompact"
				| "supportsParkClaim"
				| "claimPark"
				| "holderPids"
				| "attachSession"
				| "agentDir"
				| "reserveHandle"
			>
		>;

	readonly writer: SessionEventWriter;

	readonly defaults: RpcHostSessionDefaults;

	readonly createBinding: typeof createRpcSessionBinding;

	readonly connectionOptions: Parameters<typeof createRpcSessionBinding>[4];

	readonly pendingCapabilities = new Map<string, string[]>();
	/** Roles each connection declared through set_client_info (senpi#3811). */
	readonly connectionRoles = new ConnectionRoles();
	/** senpi#6245: read once at host start; true only under the dated migration opt-out. */
	readonly allowUnattached = readUnattachedOptOut(process.env);
	/** Who may answer each run's prompts (senpi#7572); memory only. */
	readonly answerers = new PromptAnswerers();

	readonly finalizations = new Map<string, { promise: Promise<void>; resolve: () => void }>();

	readonly idleNow: () => number;

	readonly idleEvictionMs: number;
	readonly onTelemetryContainmentLost: (sessionId: string) => void;

	readonly emptyExitMs: number;

	readonly onEmptyExit?: () => void;

	readonly canExitWhenEmpty?: () => boolean;

	sweepTimer: ReturnType<typeof setInterval> | undefined;

	uninstallEffectSink: (() => void) | undefined;

	drainTimer: ReturnType<typeof setInterval> | undefined;

	draining = false;
	/** When this generation began its handoff drain, on `idleNow`'s clock. */
	drainStartedAt: number | undefined;
	/** The drain's wait on a prompt still in preflight (senpi#8061, `RpcSessionIdlePolicy.handoffGraceMs`). */
	readonly handoffGraceMs: number;
	/** When the supervisor retires a generation still draining (senpi#8511, `RpcSessionIdlePolicy.handoffRetireMs`). */
	readonly handoffRetireMs: number;
	/** When a drain pass first saw each open preflight, on `idleNow`'s clock: its own wait counts from here (senpi#8514). */
	readonly preflightsSeenAt = new WeakMap<PromptPreflight, number>();
	/** Idle sessions whose turn input this generation refused past its grace: the next drain pass parks them (senpi#8514). */
	readonly refusedParks = new Set<string>();
	/** A conditional drain admits no further requests, including on already accepted connections. */
	conditionalDrain = false;

	handoffParks = 0;

	drainExitRequested = false;
	/** A drain pass awaiting its transcript-directory checks, and whether another was asked for meanwhile. */
	drainPass: Promise<void> | undefined;
	drainPassAgain = false;
	/** An occupancy sweep awaiting its transcript-directory checks; the next tick retries while it runs. */
	idleSweep: Promise<void> | undefined;

	readonly handoffClosed = new Set<string>();

	/** Sessions whose automatic turns this draining generation already held (senpi#3114, `session-drain-hold.ts`). */
	readonly drainHeldSessions = new Set<string>();

	readonly activeRequests = new Map<string | undefined, number>();

	/** Called after any request for that session settles; a release waits here for the others to finish. */
	readonly requestSettledListeners = new Map<string, Set<() => void>>();

	readonly onHandoffParked?: RpcSessionIdlePolicy["onHandoffParked"];

	readonly handoverParkedDir?: string;

	emptySince: number | undefined;

	/** Halves the idle window while the host reports memory pressure; never refuses work. */
	memoryPressure = false;

	/** senpi#7020: what this host is still taking over from a predecessor; `list_sessions` reports it as `handover`. */
	inheritedHandover: InheritedHandover | undefined = undefined;
	/** A compact recovery token belongs to one physical acceptance lane. Negotiate legacy JSONL during overlap. */
	awaitingPredecessorScan: boolean;

	/** The release_session teardown; the router installs its own member here, so it owns the step. */
	releaseTeardown = (sessionId: string, sessionPath: string): Promise<boolean> =>
		tearDownReleased(this, sessionId, sessionPath);

	/** Live kernel view the host injects; absent until start, and a session with no kernel reads zeros. */
	hostMemoryView:
		| { readonly mainHeapBytes: () => number; readonly kernels: () => readonly RpcHostKernelMemory[] }
		| undefined;

	constructor(
		registry: Pick<
			RpcSessionRegistry,
			| "openSession"
			| "peek"
			| "getForCommand"
			| "beginClose"
			| "close"
			| "closeMarked"
			| "list"
			| "size"
			| "warm"
			| "closeGraceMs"
		> &
			Partial<
				Pick<
					RpcSessionRegistry,
					| "supportsCompact"
					| "supportsParkClaim"
					| "claimPark"
					| "holderPids"
					| "attachSession"
					| "agentDir"
					| "reserveHandle"
				>
			>,
		writer: SessionEventWriter,
		defaults: RpcHostSessionDefaults,
		createBinding: typeof createRpcSessionBinding = createRpcSessionBinding,
		connectionOptions: Parameters<typeof createRpcSessionBinding>[4] = {},
		idle?: RpcSessionIdlePolicy,
	) {
		// Every connection hears an account's new limit windows, whichever session's request reported them.
		this.stopLimitBroadcast = subscriptionLimits.subscribe((limits) =>
			writer.broadcastHostRecord({ type: "subscription_limits", ...limits }),
		);
		this.registry = registry;
		this.writer = writer;
		// The writer's background routes stay local (D11 S3-5): it reads each connection's declared origin from here.
		writer.originOf = (connection) => this.connectionRoles.originOf(connection);
		// omo-relay-daemon#307: roles read each delegated socket's live record, the same object the writer keeps.
		this.connectionRoles.useDelegations((connection) => writer.delegations.viewOf(connection));
		this.defaults = defaults;
		this.awaitingPredecessorScan = idle?.handoverParkedDir !== undefined && hostGeneration(process.env) > 0;
		this.createBinding = createBinding;
		this.connectionOptions = {
			...connectionOptions,
			capabilities:
				connectionOptions.capabilities && advertisedCompactCapabilities(connectionOptions.capabilities, false),
		};
		this.idleNow = idle?.now ?? Date.now;
		this.idleEvictionMs = idle?.idleEvictionMs ?? Number.POSITIVE_INFINITY;
		this.emptyExitMs = idle?.emptyExitMs ?? Number.POSITIVE_INFINITY;
		this.onEmptyExit = idle?.onEmptyExit;
		this.onTelemetryContainmentLost = idle?.onTelemetryContainmentLost ?? exitForTelemetryContainment;
		this.onHandoffParked = idle?.onHandoffParked;
		this.handoffGraceMs = idle?.handoffGraceMs ?? DEFAULT_HANDOFF_GRACE_MS;
		this.handoffRetireMs = idle?.handoffRetireMs ?? Number.POSITIVE_INFINITY;
		this.handoverParkedDir = idle?.handoverParkedDir;
		this.canExitWhenEmpty = idle?.canExitWhenEmpty;
		writer.status.setSource(registryStatusSource(registry));
		writer.status.setLastEffectProvider((sessionId) => {
			const session = this.registry.peek(sessionId)?.runtime?.session;
			if (session === undefined) return undefined;
			const latest = latestSessionEffect(session);
			return latest === undefined
				? undefined
				: { effectId: latest.effectId, kind: latest.kind, state: latest.state };
		});
		writer.afterRecord = (sessionId) => {
			followRetainedRecord(this, sessionId);
			const session = this.registry.peek(sessionId)?.runtime?.session;
			if (session === undefined) return;
			for (const status of drainSessionEffects(session)) this.writer.status.publishEffect(sessionId, status);
		};
		this.uninstallEffectSink = installSessionEffectSink({
			owns: (session) => routingIdOf(this, session) !== undefined,
			flush: (session, statuses) => {
				const sessionId = routingIdOf(this, session);
				if (sessionId === undefined) return;
				for (const status of statuses) this.writer.status.publishEffect(sessionId, status);
			},
		});
		if (Number.isFinite(this.idleEvictionMs) || Number.isFinite(this.emptyExitMs)) {
			// Unref'd: occupancy hygiene must never be the reason the event loop stays open.
			const tickMs = Math.max(20, Math.min(5_000, Math.min(this.idleEvictionMs, this.emptyExitMs) / 4));
			this.sweepTimer = setInterval(() => {
				sweepIdleSessions(this).catch((cause: unknown) => {
					process.stderr.write(`senpi rpc occupancy sweep failed, retrying on the next tick: ${String(cause)}\n`);
				});
			}, tickMs);
			this.sweepTimer.unref?.();
		}
	}
	compactAvailable(): boolean {
		return (
			!this.awaitingPredecessorScan &&
			!this.inheritedHandover?.predecessorDraining &&
			this.registry.supportsCompact?.() === true
		);
	}
}
