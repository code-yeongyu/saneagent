/** The shapes the in-process session registry hands out: entries, launch profiles, rows and its typed error. */
import type { RetryWait } from "../../core/retry-wait.ts";
import type { ProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import type { AgentSessionLaunchProfile, AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type { EventLoopSlicer } from "../../core/event-loop-slicer.ts";
import type { HostMcpRegistry } from "../../core/extensions/builtin/mcp/host-registry.ts";
import type { SessionContext, SessionKind } from "../../core/extensions/types.ts";
import { EMPTY_SESSION_CONTEXT } from "../../core/extensions/types.ts";
import { frozenPersona } from "../../core/session-persona.ts";
import type { ThreadSettledBy } from "../../core/session-settled.ts";
import type { SessionPathReservations } from "./host-reservations.ts";
import type { PreparableRuntimeFactory } from "./host-warm.ts";
import type { SessionAcceptanceLane } from "./session-acceptance-lane.ts";
import type { SessionContextOverlay } from "./session-context-patch.ts";
import type { PublishedSessionContext } from "./session-status.ts";
import type { SessionWorkerClient } from "./session-worker-client.ts";
import type { SessionTelemetryState } from "./session-router-telemetry.ts";

/** The immutable flags selected when a routing session is opened. */
export interface RpcSessionLaunchProfile extends AgentSessionLaunchProfile {
	attended?: false;
	/** Host-internal: a successor reopens a session that was live on its predecessor (senpi#7020). */
	continued?: true;
	sessionPath?: string;
	/**
	 * Durable session id chosen by the caller, applied ONLY when this open creates the session.
	 * An existing session file keeps the id in its header, so a resume never rewrites identity.
	 */
	durableSessionId?: string;
}

export type SessionRuntime = AgentSessionRuntime;
export type RpcSessionState = "opening" | "open" | "closing" | "quarantined" | "closed";

export interface RpcSessionEntry {
	state: RpcSessionState;
	/** Built speculatively: no public identity, attachment, listing, or disk persistence until claimed. */
	speculative?: boolean;
	runtime?: SessionRuntime;
	worker?: SessionWorkerClient;
	/** The in-process session's ordered acceptance lane, present only while the compact-updates flag is on. */
	acceptance?: SessionAcceptanceLane;
	/** Visibility class chosen by the open, frozen for the entry's life. */
	readonly kind: SessionKind;
	/** Frozen opaque labels the open attached; `{}` when it attached none. */
	readonly context: SessionContext;
	/** `set_session_context` patches published over `context`; `context` itself stays frozen for extensions. */
	contextOverlay?: SessionContextOverlay;
	/** Resolves replacement against the runtime currently owned by this entry. */
	switchSession?: SessionRuntime["switchSession"];
	/** Rebind callback installed by the shared RPC connection handler. */
	rebindSession?: Parameters<SessionRuntime["setRebindSession"]>[0];
	scope: ProviderScope;
	profile: Readonly<RpcSessionLaunchProfile>;
	durableSessionId?: string;
	sessionPath?: string;
	/** Canonical reservation key for path-opened sessions; matches the reservations set. */
	reservationKey?: string;
	/** Key granted for the spelling this session was opened with; cleared once superseded. */
	requestedPathKey?: string;
	/** Current runtime cwd, which can change when a session is replaced. */
	cwd: string;
	/** Live attachments (open + later attaches). The runtime is disposed only when the last one closes. */
	attachments: number;
	/** The session's telemetry callers and the verdict its session last confirmed (senpi#7446); set by the first caller. */
	telemetry?: SessionTelemetryState;
	/**
	 * Opt-in retention: a dropped connection only DETACHES from this session. The
	 * entry stays open at zero attachments (still listed, still running its turn,
	 * still holding its path) until an explicit close_session or idle eviction.
	 * Requested per `open_session`; an attach may turn it on, never off.
	 */
	retainOnDisconnect?: boolean;
	/** The session path this host's handover-parked record entry is keyed by; it follows a transcript switch. */
	recordedPath?: string;
	/** The listing fields that record entry was last written with; a change rewrites it (senpi#7609). */
	recordedListing?: string;
	/** Timestamp of the last routed command / observed activity; drives idle eviction. */
	lastCommandAt: number;
	/**
	 * Set when the entry is "opening" (runtime construction in flight); resolves when it reaches
	 * "open", rejects if the construction fails. An explicit open-by-path for the same file WAITS on
	 * this to attach to the in-flight open instead of failing session_path_in_use on a healthy
	 * in-flight open (senpi#3282 review: an explicit reopen waits for the in-flight open).
	 */
	openCompletion?: Promise<void>;
	/**
	 * When the last attachment left (a retained session now standing detached), on the registry's
	 * clock; `undefined` while anyone is attached. A detached observational read does not refresh
	 * `lastCommandAt`, and the early-retirement sweep honors a minimum detach age so a transient
	 * reconnect keeps its runtime instead of re-opening cold.
	 */
	detachedAt?: number;
	lifecycleMutex: Promise<void>;
	closeCompletion?: Promise<void>;
	closeResolve?: () => void;
	closeStarted?: boolean;
}

export class RpcSessionRegistryError extends Error {
	readonly code:
		| "unknown_session"
		| "session_closing"
		| "session_path_in_use"
		| "session_held"
		| "session_id_in_use"
		| "session_reservation_limit"
		| "invalid_path"
		| "invalid_session_id"
		| "session_not_held"
		| "telemetry_update_unconfirmed"
		| "open_failed";
	/** Machine-readable context for the wire (`errorData`): who holds a path, when to retry. */
	readonly detail?: Readonly<Record<string, unknown>>;

	constructor(code: RpcSessionRegistryError["code"], reason?: string, detail?: Readonly<Record<string, unknown>>) {
		super(code === "open_failed" && reason ? `${code}: ${reason}` : code);
		this.code = code;
		this.name = "RpcSessionRegistryError";
		if (detail) this.detail = detail;
	}
}

export interface RpcSessionRegistryOptions {
	agentDir: string;
	/** A factory with `prepare` also gives the registry `warm` (senpi#2314). */
	createRuntime: PreparableRuntimeFactory;
	mcpRegistry?: HostMcpRegistry;
	/** Injectable clock (defaults to Date.now) so idle bookkeeping is testable. */
	now?: () => number;
	/** Maximum time to wait for graceful runtime teardown before forced release. */
	closeGraceMs?: number;
	/**
	 * Cross-GENERATION path claims. During a handoff two hosts are alive at once, and only a
	 * claim outside either process can keep them off one JSONL. Absent for an embedded registry
	 * that is the only host of its agent directory.
	 */
	pathReservations?: SessionPathReservations;
	/** Called after every entry is added or removed, with the new count (the zero-session trim's signal). */
	onSizeChange?: (size: number) => void;
	/**
	 * How an existing session file is loaded. `sliced` (the default) yields to the event loop while a
	 * large transcript loads, because every session of an in-process host shares that loop (senpi#3518).
	 * A session worker owns its isolate's loop, so it loads in one synchronous pass, exactly as before.
	 */
	sessionFileLoad?: "sliced" | "blocking";
	/** Slicer for a `sliced` load; defaults to an 8 ms budget on the real clock. */
	createSlicer?: () => EventLoopSlicer;
	/** A session worker's own registry: its host owns the acceptance lane, so the isolate opens none. */
	workerIsolate?: true;
}

/** Host-side lifecycle policy for one `open_session`, distinct from the session's launch profile. */
export interface RpcSessionOpenOptions {
	/** Host-only handle already issued while this file's writer was on a predecessor. */
	readonly routedHandle?: string;
	/** Router-owned park construction; never accepted directly from the wire. */
	speculative?: boolean;
	/** Refuse unless the registry already owns the path; never prepare or construct a writer. */
	attachOnly?: boolean;
	/** Keep the session alive when its last client disconnects (`open_session.retain_on_disconnect`). */
	retainOnDisconnect?: boolean;
	/**
	 * No client asked for this open (a successor restoring its predecessor's sessions, senpi#7020): it counts no
	 * attachment, since no connection could ever release one, and an attach it lands on is left as it is.
	 */
	unattached?: boolean;
}

/** One `list_sessions` row. `context` is published only to a listing that asked for workers. */
export interface RpcSessionRow {
	sessionId: string;
	durableSessionId?: string;
	sessionPath?: string;
	cwd: string;
	name?: string;
	status: Exclude<RpcSessionState, "quarantined">;
	attachments: number;
	/** True when the session outlives its last attachment; once granted, never revoked. */
	retain_on_disconnect: boolean;
	kind: SessionKind;
	context: PublishedSessionContext;
	/** Milliseconds since the last routed command or session-owned activity refreshed the idle window. */
	idleMs: number;
	/** The session's tool child (senpi#3566): `none` until its first job, then `live` or `exited`. */
	tool_child: { state: "none" | "live" | "exited"; generation?: number; pid?: number };
	/** The session file's archived flag (`set_session_archived`); a thread list hides archived rows by default. */
	archived: boolean;
	/** The session file's Done flag (`set_session_settled`); a Done row stays listed. */
	settled: boolean;
	/** How the session reached Done; present only on a settled row whose flag was written with a `by`. */
	settledBy?: ThreadSettledBy;
	/** `running` while a turn is in flight (the `session_status` streaming state), else `idle`. */
	activity: "running" | "idle";
	/** senpi#7025: the auto-retry wait a running session sleeps through; absent when it is not waiting. */
	waiting?: RetryWait;
	hold?: import("./session-row-hold.ts").SessionRowHold;
	/** The session's current model; absent while unknown (an opening session). */
	model?: { provider: string; id: string };
	/** `none`: a memory-only session (senpi#7567), never the user's conversation; a session list leaves it out. */
	persistence?: "none";
	/**
	 * senpi#7609: a retained session parked on this endpoint and not loaded. Its row has no memory, presence or
	 * generation; a command that brings work (an attach, a prompt) loads it under this handle first, a read does not.
	 */
	dormant?: true;
}

export interface OpenRpcSession {
	sessionId: string;
	durableSessionId: string;
	sessionPath?: string;
	/** True when this open attached to an already-open session instead of creating one. */
	attached?: boolean;
}

/** Freezes an open's launch inputs, including the nested objects a client supplied. */
export function frozenProfile(profile: RpcSessionLaunchProfile): Readonly<RpcSessionLaunchProfile> {
	return Object.freeze({
		...profile,
		...(profile.holderEndpoint ? { holderEndpoint: Object.freeze({ ...profile.holderEndpoint }) } : {}),
		...(profile.creationModel ? { creationModel: Object.freeze({ ...profile.creationModel }) } : {}),
		...(profile.sessionContext ? { sessionContext: Object.freeze({ ...profile.sessionContext }) } : {}),
		...(profile.sessionEnv ? { sessionEnv: Object.freeze({ ...profile.sessionEnv }) } : {}),
		...(profile.persona ? { persona: frozenPersona(profile.persona) } : {}),
		...(profile.retryFallback
			? {
					retryFallback: Object.freeze({
						modelFallback: profile.retryFallback.modelFallback,
						fallbackChains: Object.freeze(
							Object.fromEntries(
								Object.entries(profile.retryFallback.fallbackChains).map(([key, entries]) => [
									key,
									Object.freeze([...entries]),
								]),
							),
						),
						...(profile.retryFallback.modelConfigFallback === undefined
							? {}
							: { modelConfigFallback: profile.retryFallback.modelConfigFallback }),
					}),
				}
			: {}),
	});
}

/**
 * The visibility class and labels an entry keeps for its life, normalized once here so no
 * lifecycle, listing or delivery decision has to re-apply the defaults. Reads the already
 * frozen profile, so the entry and the runtime share one frozen context object.
 */
export function sessionIdentity(profile: Readonly<RpcSessionLaunchProfile>): {
	readonly kind: SessionKind;
	readonly context: SessionContext;
} {
	return { kind: profile.sessionKind ?? "interactive", context: profile.sessionContext ?? EMPTY_SESSION_CONTEXT };
}
