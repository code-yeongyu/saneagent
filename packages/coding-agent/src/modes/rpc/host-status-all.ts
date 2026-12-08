/**
 * `senpi host status --all`: one status row per endpoint an agent directory holds state for.
 *
 * Enumeration is the daemon directory (`listHostEndpoints`), and every row is the single-socket
 * report read with `prune: false` - so this answer removes NOTHING. Dead generations stay visible as
 * `alive: false` rows, an endpoint whose host exited stays listed through its `endpoint.json`, and
 * the reclaiming of what ended is a separate, evidence-gated command rather than a side effect of
 * looking. A directory that names no socket still gets a row (`socket: null`), built from the
 * directory alone, because it is exactly what an operator asking "what is on this machine" needs to
 * see.
 *
 * Every row carries the endpoint's `endpoint_kind` and the liveness verdict (`host-endpoint-liveness.ts`)
 * as `alive` (routable) plus `reason` when it is not. `alive` is judged from what the socket itself
 * answered, never from the directory's record of it: a socket that answers without naming an instance
 * is not routable, whatever generation the directory last recorded. A `tui` row is read under
 * TUI_PROBE_TIMEOUT_MS whatever budget the caller grants the hosts, so one suspended terminal costs the
 * listing 1.5 s, not 10; it is sent `get_protocol_info` and `list_sessions` only - the two commands a
 * terminal endpoint and a host both answer - and carries `owner`: the terminal process and the one
 * session it holds, from the socket's answer while it answers and, after an unclean exit, from the
 * session record its registration wrote (guarded by pid and processStartTime, senpi#2680). A host row
 * also carries `stale_old_engine`: whether `senpi host gc` would stop it as a
 * stale older-engine leftover (`host-stale-engine.ts`, #3268), judged with observing reads only.
 */

import { engineBuildIdentity } from "../../core/engine-build-identity.ts";
import { isHostCrash, readHostCrashRecords } from "./host-crash-record.ts";
import { readHostRegistration } from "./host-daemon-registration.ts";
import { type EndpointKind, type HostDaemonDirectory, hostDaemonDirectoryPaths } from "./host-daemon-paths.ts";
import {
	answeredInstance,
	type EndpointLiveness,
	endpointProbeTimeoutMs,
	judgeEndpointLiveness,
} from "./host-endpoint-liveness.ts";
import { type HostEndpointEntry, type HostEndpointIdentitySource, listHostEndpoints } from "./host-endpoints.ts";
import { readGenerationRows } from "./host-generations.ts";
import { readTuiSessionRecord, tuiSessionRecordMatches } from "./host-tui-session-record.ts";
import { withHostUnits } from "./host-unit-placement.ts";
import { judgeStaleEngine, type StaleEngineOptions } from "./host-stale-engine.ts";
import { type HostStatusReport, probeHostStatus } from "./host-status.ts";
import { type HostSessionRow, readClaimRows } from "./host-status-rows.ts";
import { rpcKeyRoot, withRpcKeyRoot } from "./rpc-auth-client.ts";

/** Who serves a `tui` endpoint: the terminal process (as recorded) and the session it holds - from its
 * answer while it answers, and from the registration record after an unclean exit (senpi#2680). */
export interface TuiEndpointOwner {
	readonly pid: number | null;
	readonly cwd: string | null;
	readonly session: { readonly id: string; readonly path: string | null; readonly name: string | null } | null;
}

export interface HostEndpointStatus extends Omit<HostStatusReport, "socket"> {
	readonly socket: string | null;
	readonly dir: string;
	readonly identity: HostEndpointIdentitySource;
	readonly endpoint_kind: EndpointKind;
	/** `true` exactly when the endpoint is routable: it answered with an instance its directory recorded. */
	readonly alive: boolean;
	/** Why a row is not alive: still running but not answering, or provably gone. `null` when alive. */
	readonly reason: Exclude<EndpointLiveness, "routable"> | null;
	/** `tui` rows only; `null` for a host endpoint. */
	readonly owner: TuiEndpointOwner | null;
	/** A running older-engine host that holds nothing and outlived its idle window: `senpi host gc` stops it. */
	readonly stale_old_engine: boolean;
}

/**
 * Endpoints read at once. Each read holds a socket and a few files open until its budget runs out, so
 * an unbounded fan-out over hundreds of hung hosts hit EMFILE under a 256-descriptor hard limit and
 * returned no rows at all; up to this many hung hosts still cost about one budget in total.
 */
export const STATUS_ALL_MAX_IN_FLIGHT = 64;

interface StatusAllOptions {
	readonly agentDir: string;
	readonly includeWorkers: boolean;
	/** Budget for each read of each host endpoint's socket, default 10 s (`readHostStatus`); `tui` rows never exceed 1.5 s. */
	readonly timeoutMs?: number;
	readonly staleEngine?: StaleEngineOptions;
	/** Replaces the per-endpoint read; tests observe how many run at once. */
	readonly _test?: { readonly readEndpoint?: (endpoint: HostEndpointEntry) => Promise<HostEndpointStatus> };
}

/**
 * Endpoints are read concurrently, at most STATUS_ALL_MAX_IN_FLIGHT at a time, each under its own
 * budget, so hung hosts cost about one budget per STATUS_ALL_MAX_IN_FLIGHT rather than one each; rows
 * keep the enumeration order (sorted by directory name).
 */
/** Its probes prove each endpoint's host from the agent dir's key root, as ensureHost does (omo#15197). */
export function readAllHostStatus(options: StatusAllOptions): Promise<readonly HostEndpointStatus[]> {
	return withRpcKeyRoot(rpcKeyRoot({}, options.agentDir), () => readAllHostStatusInKeyRoot(options));
}

async function readAllHostStatusInKeyRoot(options: StatusAllOptions): Promise<readonly HostEndpointStatus[]> {
	const endpoints = await listHostEndpoints(options.agentDir);
	const read = options._test?.readEndpoint ?? ((endpoint: HostEndpointEntry) => endpointStatus(endpoint, options));
	const rows: HostEndpointStatus[] = new Array(endpoints.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		for (let index = next++; index < endpoints.length; index = next++) {
			const endpoint = endpoints[index];
			if (endpoint !== undefined) rows[index] = await read(endpoint);
		}
	};
	await Promise.all(Array.from({ length: Math.min(STATUS_ALL_MAX_IN_FLIGHT, endpoints.length) }, worker));
	return rows;
}

async function endpointStatus(endpoint: HostEndpointEntry, options: StatusAllOptions): Promise<HostEndpointStatus> {
	const located = { dir: endpoint.dir, identity: endpoint.identity, endpoint_kind: endpoint.endpoint_kind };
	const paths = hostDaemonDirectoryPaths(endpoint.dir);
	if (endpoint.socket === null) {
		const verdict = livenessFields(await judgeEndpointLiveness(paths, undefined));
		const status = await unaddressableStatus(endpoint.dir);
		const owner = endpoint.endpoint_kind === "tui" ? await tuiOwner(paths, status, []) : null;
		return { ...status, socket: null, ...located, ...verdict, owner, stale_old_engine: false };
	}
	const { report, answered, listing } = await probeHostStatus(
		{ socket: endpoint.socket, agentDir: options.agentDir, includeWorkers: options.includeWorkers },
		{ prune: false, timeoutMs: endpointProbeTimeoutMs(endpoint.endpoint_kind, options.timeoutMs) },
	);
	// A host that answered but could not be proven is alive, never `dead`; it named no instance anyone could trust.
	const verdict = await judgeEndpointLiveness(
		paths,
		report.refusal !== null ? null : answered === undefined ? undefined : answeredInstance(answered),
	);
	const owner = endpoint.endpoint_kind === "tui" ? await tuiOwner(paths, report, listing) : null;
	const stale =
		endpoint.endpoint_kind === "rpc_host" && verdict === "routable"
			? await staleOldEngine(endpoint.socket, options)
			: false;
	return { ...report, ...located, ...livenessFields(verdict), owner, stale_old_engine: stale };
}

async function staleOldEngine(socket: string, options: StatusAllOptions): Promise<boolean> {
	const staleEngine = options.staleEngine ?? {};
	return (await judgeStaleEngine(socket, options.agentDir, staleEngine.client ?? engineBuildIdentity(), staleEngine))
		.stale;
}

/**
 * The recorded pid of the pointer's generation, and the one session row a terminal endpoint lists; a
 * terminal that does not answer is named by the session record its registration wrote - and only
 * when that record's pid and processStartTime match the current generation, so a socket path a new
 * terminal reuses never inherits the session the previous one held (senpi#2680).
 */
async function tuiOwner(
	paths: HostDaemonDirectory,
	status: Pick<HostStatusReport, "generations">,
	listing: readonly HostSessionRow[],
): Promise<TuiEndpointOwner> {
	const row = listing[0];
	const pid = status.generations.find((generation) => generation.current)?.pid ?? null;
	if (row !== undefined) {
		return { pid, cwd: row.cwd ?? null, session: { id: row.id, path: row.session_path, name: row.name } };
	}
	const registered = await readHostRegistration(paths);
	const record = registered === undefined ? undefined : await readTuiSessionRecord(paths);
	if (registered === undefined || record === undefined || !tuiSessionRecordMatches(record, registered.record)) {
		return { pid, cwd: null, session: null };
	}
	return { pid, cwd: record.cwd, session: { id: record.id, path: record.path, name: record.name } };
}

function livenessFields(verdict: EndpointLiveness): Pick<HostEndpointStatus, "alive" | "reason"> {
	return verdict === "routable" ? { alive: true, reason: null } : { alive: false, reason: verdict };
}

async function unaddressableStatus(dir: string): Promise<Omit<HostStatusReport, "socket">> {
	const paths = hostDaemonDirectoryPaths(dir);
	const generations = await withHostUnits(await readGenerationRows(paths, { includeDead: true }));
	const claims = await readClaimRows(paths, generations);
	// Without the socket no generation can be proven to serve it, so nothing is elected or offered as a candidate.
	// The rows include dead generations: one the pointer still names is not the current one (senpi#4139).
	const current = generations.find((generation) => generation.current && generation.alive);
	return {
		reachable: false,
		refusal: null,
		lifecycle: null,
		unresponsive: null,
		pid: null,
		pid_source: "none",
		processStartTime: null,
		instanceId: null,
		generation: null,
		engineVersion: null,
		capabilities: [],
		launchProfile: null,
		runtimeBuildId: null,
		binaryPath: null,
		installPresent: null,
		handover: null,
		sessions: { total: 0, interactive: 0, worker: 0, retained: 0, foreign_attached: 0, foreign_retained: 0 },
		zombies: null,
		rss_mb: null,
		host_rss_mb: null,
		host_footprint_mb: null,
		open_fds: null,
		memory_pressure: null,
		path_identity_resolver: null,
		env_keys: [],
		generations,
		pointer: current
			? { state: "current", instanceId: current.instanceId, candidates: [] }
			: { state: "missing", instanceId: null, candidates: [] },
		crashes: readHostCrashRecords(dir).filter(isHostCrash).length,
		shard: null,
		session_rows: [],
		claims_live: claims.filter((claim) => claim.live).length,
		claims: [],
	};
}
