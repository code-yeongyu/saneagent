/**
 * The `get_protocol_info` answer as a CLIENT reads it: the shape, and the tolerant parse that
 * produces it.
 *
 * This is a BOUNDARY: everything past it is typed, and nothing past it re-validates. Every identity
 * field is optional because a host from an older release answers without them, and an absent field
 * stays absent rather than being defaulted - a guessed `0` generation or a guessed ordinal would be
 * a comparison a client could act on, which is precisely what must not happen (I2). The one field
 * that IS defaulted is `protocolVersion`, to `0`, because no client speaks protocol 0: a reply from
 * before the field existed therefore fails closed instead of matching.
 */
import { parsePathIdentityResolverStatus, type PathIdentityResolverStatus } from "./path-identity-status.ts";
import { type EngineBuildIdentity, type EngineOrdinal, engineIdentityOf } from "../../core/engine-build-identity.ts";
import type { RpcLaunchProfile } from "./rpc-types.ts";
import { parseRuntimeBuildId } from "./runtime-build-id.ts";

/**
 * A `get_protocol_info` answer as a CLIENT reads it. Every identity field is optional because a
 * host from an older release answers without them; absence is read as "uncomparable", never as zero.
 */
export interface HostProtocolInfo {
	/**
	 * Absent on older hosts. A stopping generation never admits a new session; an unresponsive one is a supervisor whose
	 * child stopped answering new connections (oh-my-openagent#14659): it refuses new work until a successor takes over.
	 */
	readonly lifecycle?: HostLifecycle;
	/** Present exactly when `lifecycle` is `unresponsive`: since when, and when the child last answered (ISO 8601). */
	readonly unresponsive?: { readonly since: string; readonly last_answered_at: string | null };
	readonly protocolVersion: number;
	/** Informational only. Nothing in this module compares it. */
	readonly serverVersion: string;
	readonly capabilities: readonly string[];
	/** Which host PROCESS answered. A handoff is complete exactly when this value changes. */
	readonly instanceId?: string;
	/** The asking connection's own id on a multi-session host; absent on classic and older hosts. */
	readonly connectionId?: string;
	/** Which generation of the daemon that process is; `0` until the first handoff. */
	readonly generation?: number;
	readonly engineVersion?: string;
	readonly engineOrdinal?: EngineOrdinal;
	readonly launch_profile?: RpcLaunchProfile;
	/** Whether the answering host's memory sampler reads pressure right now; absent on classic and older hosts. */
	readonly memory_pressure?: boolean;
	/** The permission system's path identity resolver as the host reports it; absent on older hosts. */
	readonly path_identity_resolver?: PathIdentityResolverStatus;
	/** Content digest of the runtime the host loaded at startup (`sha256:<64 hex>`); absent on older hosts. */
	readonly runtimeBuildId?: string;
	/** The runtime root the host runs (senpi#7086); absent on older hosts. */
	readonly installPath?: string;
	/** Whether that runtime root is still on disk when the host answered; absent on older hosts. */
	readonly installPresent?: boolean;
	/** The agent directory the host reads and writes; absent on older hosts. Only a client of the same dir may replace it. */
	readonly agentDir?: string;
	/** The conditional idle handover this host holds, as it reported it. */
	readonly handover?: Readonly<Record<string, unknown>>;
}

export type HostLifecycle = "ready" | "stopping" | "unresponsive";

function parseLifecycle(value: unknown): HostLifecycle | undefined {
	return value === "ready" || value === "stopping" || value === "unresponsive" ? value : undefined;
}

function parseUnresponsive(value: unknown): HostProtocolInfo["unresponsive"] {
	if (!isRecord(value) || typeof value.since !== "string") return undefined;
	const last = value.last_answered_at;
	return { since: value.since, last_answered_at: typeof last === "string" ? last : null };
}

/** Parses the `data` of a `get_protocol_info` reply. Unknown or malformed identity fields are dropped, not guessed. */
export function parseHostProtocolInfo(data: unknown): HostProtocolInfo | undefined {
	if (!isRecord(data) || typeof data.serverVersion !== "string") return undefined;
	if (!Array.isArray(data.capabilities) || !data.capabilities.every((entry) => typeof entry === "string")) {
		return undefined;
	}
	const ordinal = parseEngineOrdinal(data.engineOrdinal);
	const launchProfile = parseLaunchProfile(data.launch_profile);
	const runtimeBuildId = parseRuntimeBuildId(data.runtimeBuildId);
	const pathIdentityResolver = parsePathIdentityResolverStatus(data.path_identity_resolver);
	const lifecycle = parseLifecycle(data.lifecycle);
	const unresponsive = parseUnresponsive(data.unresponsive);
	return {
		// A reply without a protocol version predates the field; 0 never matches, so it fails closed.
		protocolVersion: typeof data.protocolVersion === "number" ? data.protocolVersion : 0,
		serverVersion: data.serverVersion,
		capabilities: data.capabilities,
		...(lifecycle !== undefined && { lifecycle }),
		...(lifecycle === "unresponsive" && unresponsive !== undefined && { unresponsive }),
		...(typeof data.instanceId === "string" && { instanceId: data.instanceId }),
		...(typeof data.connectionId === "string" && { connectionId: data.connectionId }),
		...(typeof data.generation === "number" &&
			Number.isSafeInteger(data.generation) && { generation: data.generation }),
		...(typeof data.engineVersion === "string" && { engineVersion: data.engineVersion }),
		...(ordinal && { engineOrdinal: ordinal }),
		...(launchProfile && { launch_profile: launchProfile }),
		...(typeof data.memory_pressure === "boolean" && { memory_pressure: data.memory_pressure }),
		...(pathIdentityResolver !== undefined && { path_identity_resolver: pathIdentityResolver }),
		...(runtimeBuildId !== undefined && { runtimeBuildId }),
		...(typeof data.installPath === "string" && data.installPath !== "" && { installPath: data.installPath }),
		...(typeof data.installPresent === "boolean" && { installPresent: data.installPresent }),
		...(typeof data.agentDir === "string" && data.agentDir !== "" && { agentDir: data.agentDir }),
		...(isRecord(data.handover) && { handover: data.handover }),
	};
}

/** An engine ordinal on the wire: exactly five numbers, else `undefined` (never a guessed ordinal). */
export function parseEngineOrdinal(value: unknown): EngineOrdinal | undefined {
	if (!Array.isArray(value) || value.length !== 5 || !value.every((part) => typeof part === "number"))
		return undefined;
	return [value[0], value[1], value[2], value[3], value[4]];
}

/** A requester's stated engine `{ text, ordinal }`: `undefined` when it sent none, `null` when what it sent is malformed. */
export function parseWireEngine(value: unknown): EngineBuildIdentity | undefined | null {
	if (value === undefined) return undefined;
	if (!isRecord(value) || typeof value.text !== "string") return null;
	const ordinal = parseEngineOrdinal(value.ordinal);
	return ordinal === undefined ? null : engineIdentityOf(value.text, ordinal);
}

function parseLaunchProfile(value: unknown): RpcLaunchProfile | undefined {
	if (!isRecord(value) || typeof value.profile_id !== "string" || !isRecord(value.core)) return undefined;
	const { extensions, multi_session, session_runtime } = value.core;
	if (!Array.isArray(extensions) || !extensions.every((entry) => typeof entry === "string")) return undefined;
	if (typeof multi_session !== "boolean") return undefined;
	if (session_runtime !== "in-process" && session_runtime !== "worker") return undefined;
	return { profile_id: value.profile_id, core: { extensions, multi_session, session_runtime } };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
