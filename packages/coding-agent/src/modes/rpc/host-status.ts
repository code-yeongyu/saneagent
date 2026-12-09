/**
 * What a client can observe about the daemon on one socket, in one record.
 *
 * Everything that describes the RUNNING host comes from the host's own answers - `get_protocol_info`
 * for identity, `list_sessions` for occupancy - because files describe the past and the socket
 * describes the present. Everything that describes the DAEMON DIRECTORY (which generations exist,
 * which environment scope the last ensure granted) comes from disk, because a generation that no
 * longer answers is exactly what an operator is looking for when they ask.
 *
 * A socket nobody serves is not an error here: `reachable: false` with the same field set is the
 * answer, so a caller parses one shape either way and branches on one boolean.
 */
import { isHostCrash, readHostCrashRecords } from "./host-crash-record.ts";
import { readDaemonEnvKeys } from "./host-daemon-env.ts";
import { createHostDaemonPaths, parseShardSocket, type ShardKind } from "./host-daemon-paths.ts";
import { readHostRegistration } from "./host-daemon-registration.ts";
import type { HostProtocolInfo } from "./host-decision.ts";
import type { HostLifecycle } from "./host-protocol-info.ts";
import { type HostGenerationRow, pruneDeadGenerations, readGenerationRows } from "./host-generations.ts";
import { type HostUnit, withHostUnits } from "./host-unit-placement.ts";
import { OBSERVE_REQUEST_FIELD } from "./host-observe-request.ts";
import { electPointer, type HostPointerState } from "./host-pointer-election.ts";
import type { PathIdentityResolverStatus } from "./path-identity-status.ts";
import { observeProtocolInfo, requestOnSocket } from "./host-probe.ts";
import { isIdentityRefusal, probeOrIdentityRefusal } from "./host-identity-refusal.ts";
import { type HostProcessMetrics, readHostProcessMetrics } from "./host-process-metrics.ts";
import { type HostOwnerSource, resolveHostOwner } from "./host-status-owner.ts";
import type { SocketHolders } from "./socket-ownership.ts";
import { type HostPathClaimRow, type HostSessionRow, parseSessionRows, readClaimRows } from "./host-status-rows.ts";
import { rpcKeyRoot, withRpcKeyRoot } from "./rpc-auth-client.ts";
import type { RpcLaunchProfile } from "./rpc-types.ts";
import type { RpcEndpointAuthErrorCode } from "./rpc-auth-proof.ts";

const STATUS_PROBE_TIMEOUT_MS = 10_000;
/**
 * A stopping host's listing comes from its supervisor's link to the child, which a live child answers within
 * milliseconds; only a hung child reaches this bound, and `status` must not spend a second full budget on it.
 */
const STOPPING_LISTING_TIMEOUT_MS = 2_000;

/**
 * Sessions the host reports. `foreign_*` is the same count from the point of view of a client that
 * holds none of them itself: for the CLI every session belongs to somebody else, which is exactly
 * why a hard stop is gated on it.
 */
export interface HostSessionCounts {
	readonly total: number;
	readonly interactive: number;
	readonly worker: number;
	/** Open at zero attachments: retained across a disconnect, still holding its transcript. */
	readonly retained: number;
	readonly foreign_attached: number;
	readonly foreign_retained: number;
}

export type { HostChildRow, HostGenerationRow } from "./host-generations.ts";

/** A generation row as `host status` reports it: plus the cgroup and unit its supervisor runs in (senpi#7099). */
export interface HostGenerationStatusRow extends HostGenerationRow {
	readonly unit: HostUnit | null;
}
export type { HostPathClaimRow, HostSessionRow } from "./host-status-rows.ts";

export interface HostStatusReport {
	readonly reachable: boolean;
	/** The host answered but could not be proven from the key root: nothing else was read from it (omo#15197). */
	readonly refusal: { readonly code: RpcEndpointAuthErrorCode; readonly detail: string } | null;
	readonly lifecycle: HostLifecycle | null;
	/**
	 * Set while the supervisor answers for a host child that stopped answering new connections (oh-my-openagent#14659):
	 * since when, and when the child last answered. The process is alive (`pid`), unlike an endpoint nothing answers.
	 */
	readonly unresponsive: HostProtocolInfo["unresponsive"] | null;
	readonly socket: string;
	/** The process that owns the endpoint, never a registration the socket contradicts (omo#14725); `pid_source` says how it was proven. */
	readonly pid: number | null;
	readonly pid_source: HostOwnerSource;
	readonly processStartTime: string | null;
	readonly instanceId: string | null;
	readonly generation: number | null;
	readonly engineVersion: string | null;
	readonly capabilities: readonly string[];
	readonly launchProfile: RpcLaunchProfile | null;
	/** Content digest of the runtime the ANSWERING host loaded at startup; `null` when nothing answers or it predates the field. */
	readonly runtimeBuildId: string | null;
	/** The runtime root the ANSWERING host runs (senpi#7086); `null` when nothing answers or it predates the field. */
	readonly binaryPath: string | null;
	/** Whether that runtime root was still on disk when the host answered; `null` when unknown. */
	readonly installPresent: boolean | null;
	/** The conditional idle handover the answering host holds (`handover_switching`, ...); `null` when it holds none. */
	readonly handover: Readonly<Record<string, unknown>> | null;
	readonly sessions: HostSessionCounts;
	readonly zombies: number | null;
	readonly rss_mb: number | null;
	readonly host_rss_mb: number | null;
	/** The supervisor's and host's memory footprint (`phys_footprint` / `RssAnon`), which RSS understates (senpi#3110). */
	readonly host_footprint_mb: number | null;
	readonly open_fds: number | null;
	/**
	 * Whether the ANSWERING generation's memory sampler reads pressure right now (RSS above
	 * `SENPI_RPC_HOST_RSS_WARN_MB`); `null` when nothing answers or the host predates the field.
	 */
	readonly memory_pressure: boolean | null;
	/** The answering host's path identity resolver (`not_started`, `ready`, or `unavailable` naming why its worker could not start); `null` when nothing answers or the host predates the field. */
	readonly path_identity_resolver: PathIdentityResolverStatus | null;
	/** Environment NAMES the daemon was granted, never values. */
	readonly env_keys: readonly string[];
	readonly generations: readonly HostGenerationStatusRow[];
	/**
	 * Which generation the pointer names: `current`, `elected` when this read gave a lost pointer back to
	 * the one proven live generation (senpi#1911), or `missing` with the `candidates` it saw.
	 */
	readonly pointer: HostPointerState;
	/** Records in this endpoint's `crashes.jsonl`: supervised host children that DIED, not stopped. */
	readonly crashes: number;
	/** The owner-keyed shard the socket names (`<kind>-<16hex>.sock`), `null` for any other endpoint. */
	readonly shard: { readonly kind: ShardKind; readonly key: string } | null;
	/** Every listed session, only when workers were asked for; `[]` otherwise. */
	readonly session_rows: readonly HostSessionRow[];
	/** Session-path claims in `reservations/` whose owner process is still running. */
	readonly claims_live: number;
	/** Every claim in `reservations/`, whichever generation wrote it, only when workers were asked for. */
	readonly claims: readonly HostPathClaimRow[];
}

export interface HostStatusOptions {
	readonly socket: string;
	readonly agentDir?: string;
	/** Ask the host to include `kind: "worker"` rows, exactly as `list_sessions` defines the flag. */
	readonly includeWorkers?: boolean;
}

/**
 * How a status read treats the daemon directory. `prune` (the default, and the single-socket
 * `status`) removes what ended before reporting; `prune: false` (`status --all`) reports dead
 * generations as `alive: false` rows and removes nothing.
 */
export interface HostStatusReadOptions {
	readonly prune?: boolean;
	/** Budget for each read of the socket, default 10 s. */
	readonly timeoutMs?: number;
	/** Who holds the socket entry open, read only when the socket does not name its instance; `lsof` by default. */
	readonly socketHolders?: SocketHolders;
}

export async function readHostStatus(
	options: HostStatusOptions,
	read: HostStatusReadOptions = {},
): Promise<HostStatusReport> {
	return (await probeHostStatus(options, read)).report;
}

/**
 * The report plus what the socket itself said, which the report blends with the directory: `answered`
 * is the raw `get_protocol_info` answer (`undefined` when nothing answered) - the report's `instanceId`
 * falls back to the RECORDED generation, so only this says whether the socket named an instance - and
 * `listing` is every row `list_sessions` returned, whether or not the report publishes them.
 */
export async function probeHostStatus(
	options: HostStatusOptions,
	read: HostStatusReadOptions = {},
): Promise<HostStatusProbe> {
	// The host's key record lives under its own agent dir; a looker that names it proves the key from there.
	return withRpcKeyRoot(rpcKeyRoot({}, options.agentDir), () => probeHostStatusInKeyRoot(options, read));
}

interface HostStatusProbe {
	readonly report: HostStatusReport;
	readonly answered: HostProtocolInfo | undefined;
	readonly listing: readonly HostSessionRow[];
}

async function probeHostStatusInKeyRoot(
	options: HostStatusOptions,
	read: HostStatusReadOptions,
): Promise<HostStatusProbe> {
	const paths = createHostDaemonPaths({
		socket: options.socket,
		...(options.agentDir ? { agentDir: options.agentDir } : {}),
	});
	const prune = read.prune !== false;
	const includeWorkers = options.includeWorkers === true;
	// Both reads observe: looking at a host must never be what keeps it from idling out.
	const timeoutMs = read.timeoutMs ?? STATUS_PROBE_TIMEOUT_MS;
	const observed = await probeOrIdentityRefusal(() => observeProtocolInfo(options.socket, timeoutMs));
	const refused = isIdentityRefusal(observed) ? observed : undefined;
	const host = refused === undefined && !isIdentityRefusal(observed) ? observed : undefined;
	// Reading the directory is also when it is cleaned: an operator asking what runs here must not
	// be shown generations that ended, and the next reader must get the same answer.
	if (prune) await pruneDeadGenerations(paths);
	const pointer = await electPointer(paths, { write: prune });
	const generations = await withHostUnits(await readGenerationRows(paths, { includeDead: !prune }));
	const owner = await resolveHostOwner(options.socket, host?.instanceId, generations, read.socketHolders);
	const current = owner.row;
	const registered = await readHostRegistration(paths);
	const metrics = owner.pid === null ? UNOBSERVED_METRICS : await readHostProcessMetrics(owner.pid);
	// A socket that did not answer who it is will not answer what it holds: asking again would only
	// spend a second budget on a hung endpoint. A draining host still answers its listing (senpi#7132), on a short
	// budget: its supervisor answers protocol probes itself even when the child behind it hangs.
	const listingMs =
		host?.lifecycle === "stopping" || host?.lifecycle === "unresponsive"
			? Math.min(timeoutMs, STOPPING_LISTING_TIMEOUT_MS)
			: timeoutMs;
	const listing: readonly HostSessionRow[] =
		host === undefined ? [] : ((await readSessionListing(options.socket, includeWorkers, listingMs)) ?? []);
	const claims = await readClaimRows(paths, generations);
	const report: HostStatusReport = {
		reachable: host !== undefined || refused !== undefined,
		refusal: refused === undefined ? null : { code: refused.refused, detail: refused.detail },
		lifecycle: host?.lifecycle ?? null,
		unresponsive: host?.unresponsive ?? null,
		socket: options.socket,
		pid: owner.pid,
		pid_source: owner.source,
		processStartTime:
			current !== undefined && registered?.instanceId === current.instanceId && registered.record.pid === current.pid
				? (registered.record.processStartTime ?? null)
				: null,
		instanceId: host?.instanceId ?? owner.instanceId,
		generation: host?.generation ?? current?.generation ?? null,
		engineVersion: host?.engineVersion ?? current?.engineVersion ?? null,
		capabilities: host?.capabilities ?? [],
		launchProfile: host?.launch_profile ?? null,
		runtimeBuildId: host?.runtimeBuildId ?? null,
		binaryPath: host?.installPath ?? null,
		installPresent: host?.installPresent ?? null,
		handover: host?.handover ?? null,
		sessions: countSessions(listing),
		zombies: metrics.zombies,
		rss_mb: metrics.rss_mb,
		host_rss_mb: metrics.host_rss_mb,
		host_footprint_mb: metrics.host_footprint_mb,
		open_fds: metrics.open_fds,
		memory_pressure: host?.memory_pressure ?? null,
		path_identity_resolver: host?.path_identity_resolver ?? null,
		env_keys: await readDaemonEnvKeys(paths),
		generations,
		pointer,
		crashes: readHostCrashRecords(paths.dir).filter(isHostCrash).length,
		shard: parseShardSocket(options.socket),
		session_rows: includeWorkers ? listing : [],
		claims_live: claims.filter((claim) => claim.live).length,
		claims: includeWorkers ? claims : [],
	};
	return { report, answered: host, listing };
}

/**
 * The occupancy a stop decision is made on, or `undefined` when the host did not answer it. An unanswered
 * count is never an empty one (senpi#7132): whether it may be stopped anyway is the caller's decision, made
 * on whether anything answers `get_protocol_info` at all.
 */
export async function readSessionCounts(
	socket: string,
	includeWorkers: boolean,
): Promise<HostSessionCounts | undefined> {
	const listing = await readSessionListing(socket, includeWorkers);
	return listing === undefined ? undefined : countSessions(listing);
}

async function readSessionListing(
	socket: string,
	includeWorkers: boolean,
	timeoutMs = STATUS_PROBE_TIMEOUT_MS,
): Promise<readonly HostSessionRow[] | undefined> {
	const reply = await requestOnSocket(
		socket,
		{ type: "list_sessions", [OBSERVE_REQUEST_FIELD]: true, ...(includeWorkers ? { include_workers: true } : {}) },
		timeoutMs,
	);
	return parseSessionRows(reply);
}

function countSessions(rows: readonly HostSessionRow[]): HostSessionCounts {
	const attached = rows.filter((row) => row.attachments > 0).length;
	const retained = rows.length - attached;
	return {
		total: rows.length,
		interactive: rows.filter((row) => row.kind !== "worker").length,
		worker: rows.filter((row) => row.kind === "worker").length,
		retained,
		foreign_attached: attached,
		foreign_retained: retained,
	};
}

/** Identity fields of a probed host, for the `host` field of a refusal. */
export function hostSummary(host: HostProtocolInfo | undefined): Record<string, unknown> | null {
	if (host === undefined) return null;
	return {
		protocolVersion: host.protocolVersion,
		serverVersion: host.serverVersion,
		lifecycle: host.lifecycle ?? null,
		capabilities: host.capabilities,
		instanceId: host.instanceId ?? null,
		generation: host.generation ?? null,
		engineVersion: host.engineVersion ?? null,
		launchProfileId: host.launch_profile?.profile_id ?? null,
		pathIdentityResolver: host.path_identity_resolver ?? null,
	};
}

const UNOBSERVED_METRICS: HostProcessMetrics = {
	rss_mb: null,
	host_rss_mb: null,
	host_footprint_mb: null,
	open_fds: null,
	zombies: null,
};
