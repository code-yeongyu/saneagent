/**
 * What a client does when it finds - or does not find - a host on the shared RPC socket.
 *
 * One machine-wide host serves several client surfaces, so the process on the socket is
 * usually NOT this process's child. Two invariants follow, and this module is where they
 * are decided once instead of in every client:
 *
 *   I1 - never terminate, signal or replace a host you did not start. The only sanctioned
 *        replacement is the drain-based generation handoff, which ends no running work.
 *   I2 - compatibility is `protocolVersion` + capabilities, NEVER a version-string compare,
 *        and "is my build newer?" is `compareEngineOrdinal`, never `serverVersion`. An
 *        ordinal that cannot be compared (a build without git metadata, a host that reports
 *        none, an ordinal outside senpi CalVer such as a compiled omo's `[5, 1, 78]`, senpi#7040) is
 *        EQUAL, and since a handoff needs STRICTLY greater, such a pair attaches.
 *
 * The profile rule is the third guard: a handoff additionally requires the candidate's
 * extension set to be a SUPERSET of the running host's. Handing off to a narrower generation
 * would silently drop whatever the running host loaded (an editor plugin, a member bundle)
 * from every session that reopens in the new generation - so a narrower candidate attaches
 * and says so instead.
 */
import {
	comparableEngines,
	compareEngineOrdinal,
	type EngineBuildIdentity,
	engineIdentityOf,
	type EngineOrdinal,
} from "../../core/engine-build-identity.ts";
import {
	EXTENSION_EVENTS_CAPABILITY,
	SESSION_CONTEXT_CAPABILITY,
	SESSION_KIND_CAPABILITY,
} from "./custom-capability.ts";
import { describeHostHolder, type HostHolder } from "./host-holder.ts";
import { installGoneReplaces } from "./host-install-rule.ts";
import type { HostProtocolInfo } from "./host-protocol-info.ts";
import type { RpcLaunchProfile } from "./rpc-types.ts";

export { type HostProtocolInfo, parseHostProtocolInfo } from "./host-protocol-info.ts";

/** The wire protocol this build speaks. A host answering with any other number is refused, not replaced. */
export const HOST_PROTOCOL_VERSION = 1;

/**
 * HOST capability: this host drains into a successor generation on SIGUSR1 instead of dying with
 * its sessions. A host without it is attach-only - it is never renamed, signalled or upgraded.
 */
export const GENERATION_HANDOFF_CAPABILITY = "generation_handoff";

/**
 * HOST capability (senpi#7044): this host drains on SIGUSR1 like a `generation_handoff` host, and it judges every handoff
 * itself (`admit_handoff`, host-handoff-admission.ts). It replaces `generation_handoff` on such a host, so a client
 * from before the admission, which acts only on that name, never hands it off.
 */
export const HANDOFF_ADMISSION_CAPABILITY = "handoff_admission";

/** Whether the host installed the SIGUSR1 drain: it advertises either handoff capability. */
export function drainsOnSignal(capabilities: readonly string[]): boolean {
	return capabilities.includes(HANDOFF_ADMISSION_CAPABILITY) || capabilities.includes(GENERATION_HANDOFF_CAPABILITY);
}

/**
 * HOST capability (senpi#4602): every rename or remove this host makes on its public socket entry runs under the
 * endpoint's mutation fence and re-reads the endpoint owner token. Only a predecessor that advertises it is handed
 * off with the owner-token guard; an older one gets today's handoff and its late-rename race.
 */
export const ENDPOINT_OWNER_FENCE_CAPABILITY = "endpoint_owner_fence";

/** What a daemon session needs from a host before any client may attach to it. */
export const REQUIRED_HOST_CAPABILITIES = [
	"multi_session",
	EXTENSION_EVENTS_CAPABILITY,
	SESSION_CONTEXT_CAPABILITY,
	SESSION_KIND_CAPABILITY,
] as const;

export interface HostDecisionClient {
	readonly protocolVersion: number;
	readonly requiredCapabilities: readonly string[];
	readonly identity: EngineBuildIdentity;
	/**
	 * What THIS client would launch a host with. Absent = no launch spec (a bare CLI attaching to
	 * whatever is running): such a client can prove nothing about extensions, so it never hands off.
	 */
	readonly launchProfile?: RpcLaunchProfile;
	/** True when the running host's pidfile records this process as its writer (the I1 question). */
	readonly startedByUs: boolean;
	/** The platform both sides run on - one daemon is machine-local, so the host shares it. */
	readonly platform: NodeJS.Platform;
}

/** `upgrade` may hand off, `fallback` prefers no host over a mismatched one, `never` only attaches. */
export type HostDecisionPolicy = "upgrade" | "fallback" | "never";

export type HostAction = HostDecision["action"];

/** Attached anyway, with something the caller should say out loud. */
export type HostDecisionWarning =
	/** This client's extension set is missing something the host loads; upgrading would drop it. */
	| "profile_narrower_attached"
	/** The profiles differ (or cannot be compared) and no upgrade was possible. */
	| "profile_mismatch_attached";

/** Every action carries only the reasons that can produce it, so an impossible pair cannot be built. */
export type HostDecision =
	| {
			readonly action: "start";
			/** `no_host`: nothing answered. `restart_own_host`: nothing answered and the pidfile is ours. */
			readonly reason: "no_host" | "restart_own_host";
			readonly upgradeable: false;
	  }
	| {
			readonly action: "refuse";
			readonly reason: "protocol" | "capability" | "host_stopping" | "host_unresponsive";
			readonly upgradeable: false;
	  }
	| {
			readonly action: "fallback";
			readonly reason: "capability" | "engine_mismatch";
			readonly upgradeable: boolean;
	  }
	| {
			readonly action: "reuse";
			/** `handoff_unsupported`: the host predates the drain handoff. `win32_attach_only`: named pipes cannot be renamed and win32 has no SIGUSR1. */
			readonly reason: "compatible" | "handoff_unsupported" | "win32_attach_only";
			/** Whether a generation handoff against this host is possible at all, independent of the policy. */
			readonly upgradeable: boolean;
			readonly warning?: HostDecisionWarning;
	  }
	| {
			readonly action: "handoff";
			/** `install_gone`: the host runs this client's engine from an install no longer on disk (senpi#7086). */
			readonly reason: "newer_engine" | "profile" | "install_gone";
			readonly upgradeable: true;
	  };

/** What a `never` policy can answer: it attaches, starts or refuses, and never touches a running host. */
export type AttachOnlyDecision = Extract<HostDecision, { action: "start" | "reuse" | "refuse" }>;

/** Why an ensure refused. The decision's own refusals plus the one only a pidfile can produce. */
export type HostRefusalReason =
	| "protocol"
	| "capability"
	| "foreign_writer"
	| "legacy_host"
	| "host_busy"
	| "host_stopping"
	| "host_stalled"
	| "host_unresponsive"
	| "endpoint_occupied";

/**
 * An ensure that found an unusable host and refused to act on it. A refusal is FINAL by design:
 * this process may not signal a host it did not start (I1), and starting a second host on an
 * endpoint another process already owns is exactly the failure the refusal exists to prevent.
 */
export class HostEnsureRefusedError extends Error {
	readonly socket: string;
	readonly reason: HostRefusalReason;
	/** What only the caller knows: which process is in the way, and how to clear it. */
	readonly detail: string | undefined;
	/** The generation in the way, when its registration names one (`foreign_writer`). */
	readonly holder: HostHolder | undefined;
	/** `host_stopping`: at most this long until the stopping generation's budget ends; ask again then or sooner. */
	readonly retryAfterMs: number | undefined;

	constructor(
		socket: string,
		reason: HostRefusalReason,
		host: HostProtocolInfo | undefined,
		detail?: string,
		holder?: HostHolder,
		retryAfterMs?: number,
	) {
		const heldBy = holder ? ` (held by ${describeHostHolder(holder)})` : "";
		super(
			`RPC socket ${socket} refused: ${reason} - ${refusalDetail(reason, host)}${detail ? `: ${detail}` : ""}${heldBy}`,
		);
		this.name = "HostEnsureRefusedError";
		this.socket = socket;
		this.reason = reason;
		this.detail = detail;
		this.holder = holder;
		this.retryAfterMs = retryAfterMs;
	}
}

function refusalDetail(reason: HostRefusalReason, host: HostProtocolInfo | undefined): string {
	switch (reason) {
		case "protocol":
			return `the running host speaks protocol version ${host?.protocolVersion ?? "unknown"}, this build speaks ${HOST_PROTOCOL_VERSION}`;
		case "capability": {
			const missing = REQUIRED_HOST_CAPABILITIES.filter((capability) => !host?.capabilities.includes(capability));
			return `the running host is missing ${JSON.stringify(missing)}; it owns the socket, so no second host is started`;
		}
		case "foreign_writer":
			return "another process registered the host on this socket; it accepts connections but did not answer as a host, and this one may not signal it - stop that host explicitly (host stop --force), then ensure again";
		case "legacy_host":
			return "a host from before the per-socket daemon directory is still running; it is drained and replaced only while it holds no session, and no second host is started beside it";
		case "host_busy":
			return "its socket accepts connections but did not answer inside the probe budget: a live host under load, which is never ended to make room for a replacement";
		case "host_stopping":
			return "this generation is stopping; wait for its exit before launching a successor";
		case "endpoint_occupied":
			return "another process accepts connections on this socket but does not answer as a host, and no host registration names it; it is never removed while it listens, so quit the process holding it and ensure again";
		case "host_stalled":
			return "nothing reaches its socket, but its process is alive and its own loop-lag watchdog measured a recent stall: a stalled host is still serving its sessions, so it is neither stopped nor replaced";
		case "host_unresponsive":
			return `its supervisor answers, but the host behind it stopped answering new connections${host?.unresponsive ? ` at ${host.unresponsive.since}` : ""}; new work is refused there, and the turns it holds keep running until a successor takes the socket`;
		default:
			return assertNever(reason);
	}
}

export function decideHostAction(
	client: HostDecisionClient,
	host: HostProtocolInfo | undefined,
	policy: "never",
): AttachOnlyDecision;
export function decideHostAction(
	client: HostDecisionClient,
	host: HostProtocolInfo | undefined,
	policy: HostDecisionPolicy,
): HostDecision;
export function decideHostAction(
	client: HostDecisionClient,
	host: HostProtocolInfo | undefined,
	policy: HostDecisionPolicy,
): HostDecision {
	if (host === undefined) {
		return { action: "start", reason: client.startedByUs ? "restart_own_host" : "no_host", upgradeable: false };
	}
	if (host.lifecycle === "stopping") return { action: "refuse", reason: "host_stopping", upgradeable: false };
	// Never attached to: it refuses every request a new client sends (oh-my-openagent#14659).
	if (host.lifecycle === "unresponsive") return { action: "refuse", reason: "host_unresponsive", upgradeable: false };
	if (host.protocolVersion !== client.protocolVersion) {
		return { action: "refuse", reason: "protocol", upgradeable: false };
	}
	if (!client.requiredCapabilities.every((capability) => host.capabilities.includes(capability))) {
		// A host that cannot serve this client still OWNS the socket: starting a second one would
		// bind over an endpoint another process is serving. Refuse, or fall back to no host at all.
		if (policy === "fallback") return { action: "fallback", reason: "capability", upgradeable: false };
		return { action: "refuse", reason: "capability", upgradeable: false };
	}
	const upgradeable = client.platform !== "win32" && drainsOnSignal(host.capabilities);
	if (policy === "fallback" && host.engineVersion !== client.identity.text) {
		return { action: "fallback", reason: "engine_mismatch", upgradeable };
	}
	const warning = profileWarning(client, host);
	if (client.platform === "win32") {
		return { action: "reuse", reason: "win32_attach_only", upgradeable: false, ...(warning && { warning }) };
	}
	if (!upgradeable) {
		return { action: "reuse", reason: "handoff_unsupported", upgradeable: false, ...(warning && { warning }) };
	}
	if (policy === "upgrade" && client.launchProfile && host.launch_profile && supersedes(client, host)) {
		return {
			action: "handoff",
			reason: sameRelease(client.identity.ordinal, host.engineOrdinal) ? "profile" : "newer_engine",
			upgradeable: true,
		};
	}
	if (policy === "upgrade" && replacesGoneInstall(client, host)) {
		return { action: "handoff", reason: "install_gone", upgradeable: true };
	}
	return { action: "reuse", reason: "compatible", upgradeable, ...(warning && { warning }) };
}

/** The same engine, serving from an install that is gone, and an extension set that covers the host's (senpi#7086). */
function replacesGoneInstall(client: HostDecisionClient, host: HostProtocolInfo): boolean {
	if (!installGoneReplaces(host.installPresent) || host.engineOrdinal === undefined) return false;
	const running = engineIdentityOf(host.engineVersion ?? "", host.engineOrdinal);
	if (!comparableEngines(client.identity, running) || compareEngineOrdinal(client.identity, running) !== 0)
		return false;
	return covers(client.launchProfile, host.launch_profile);
}

/** A strictly newer build whose extensions cover everything the host loads - the only handoff candidate. */
function supersedes(client: HostDecisionClient, host: HostProtocolInfo): boolean {
	if (host.engineOrdinal === undefined) return false;
	if (compareEngineOrdinal(client.identity, engineIdentityOf(host.engineVersion ?? "", host.engineOrdinal)) <= 0)
		return false;
	return covers(client.launchProfile, host.launch_profile);
}

function profileWarning(client: HostDecisionClient, host: HostProtocolInfo): HostDecisionWarning | undefined {
	if (client.launchProfile === undefined || host.launch_profile === undefined) return "profile_mismatch_attached";
	if (client.launchProfile.profile_id === host.launch_profile.profile_id) return undefined;
	const clientCoversHost = covers(client.launchProfile, host.launch_profile);
	// The same plugin set installed under another root differs only in path: nothing to warn about.
	if (clientCoversHost && covers(host.launch_profile, client.launchProfile)) return undefined;
	return clientCoversHost ? "profile_mismatch_attached" : "profile_narrower_attached";
}

/**
 * The role of a launch-profile extension: the engine plugin's files are identified from the last
 * `plugin` path segment on (`plugin`, `plugin/extensions/<name>.js`), so two installs of the same
 * plugin set under different roots (a runtime directory per build) name the same roles. Every other
 * extension keeps its whole path: only the plugin's location is build-specific.
 */
function extensionRole(extension: string): string {
	const segments = extension.split(/[\\/]+/);
	const pluginAt = segments.lastIndexOf("plugin");
	return pluginAt < 0 ? extension : segments.slice(pluginAt).join("/");
}

/** Profile compatibility only: runtime identity (`runtimeBuildId`, the engine ordinal) is decided elsewhere. */
function covers(candidate: RpcLaunchProfile | undefined, running: RpcLaunchProfile | undefined): boolean {
	if (candidate === undefined || running === undefined) return false;
	const candidateRoles = new Set(candidate.core.extensions.map(extensionRole));
	return running.core.extensions.every((extension) => candidateRoles.has(extensionRole(extension)));
}

/** True when both builds are the same released version and only their build epoch differs. */
function sameRelease(candidate: EngineOrdinal, running: EngineOrdinal | undefined): boolean {
	return running !== undefined && candidate.slice(0, 4).every((part, index) => part === running[index]);
}

function assertNever(value: never): never {
	throw new Error(`unreachable host decision: ${JSON.stringify(value)}`);
}
