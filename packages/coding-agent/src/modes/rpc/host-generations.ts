/**
 * Which generations of one daemon are still RUNNING, and what a dead one leaves behind.
 *
 * The daemon directory accumulates a record per generation, and nothing used to remove one: after a
 * handoff, an idle exit or a kill, `generations/<instanceId>/host.pid` stayed, the pointer could go
 * on naming a process nobody runs, and `reservations/` kept claims of hosts that had been gone for
 * days (#1893: the directory described only dead pids while three supervisors were alive). Reading
 * it therefore has to mean pruning it - a record that names a pid nobody is running is not history,
 * it is a lie about what serves this endpoint.
 *
 * Both answers come from files rather than from the socket on purpose: a generation that no longer
 * answers is exactly what an operator is looking for, and a superseded host holding gigabytes
 * cannot be asked how many sessions it has.
 */
import { randomUUID } from "node:crypto";
import { link, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { processIsLive } from "../../utils/process-identity.ts";
import { observeProcess } from "./host-child-identity.ts";
import {
	generationPaths,
	type HostDaemonDirectory,
	type HostDaemonPaths,
	type HostGenerationPaths,
} from "./host-daemon-paths.ts";
import { parseJson, readFileOrUndefined } from "./host-daemon-state.ts";
import { type HostProcessMetrics, readHostProcessMetrics } from "./host-process-metrics.ts";
import { claimOwnerIdentity, readSessionPathClaims, type SessionPathOwner } from "./host-reservations.ts";
import { hostChildAlive } from "./host-stalled-evidence.ts";
import { readJsonObject } from "./host-state-json.ts";

/**
 * The engine host child of a generation: the process its supervisor spawned (where extensions run), as the supervisor
 * recorded it from its own spawn handle. `osStart` is the OS start clock `observeProcess` reads.
 */
export interface HostChildRow {
	readonly pid: number;
	readonly osStart: string;
}

/** One generation that is still running, as the daemon directory and the OS describe it. */
export interface HostGenerationRow {
	readonly instanceId: string;
	readonly generation: number;
	readonly pid: number;
	readonly engineVersion: string | null;
	/** Resident memory of that generation's process tree, `null` where the platform hides it. */
	readonly rss_mb: number | null;
	/** Resident memory of that generation's own supervisor and host processes, without their tools. */
	readonly host_rss_mb: number | null;
	/** Kernel memory footprint of that generation's own supervisor and host processes. */
	readonly host_footprint_mb: number | null;
	/** Session files this generation still claims in `reservations/`. */
	readonly sessions: number;
	/** True for the generation the pointer names: the one serving the socket. */
	readonly current: boolean;
	readonly alive: boolean;
	/**
	 * Present only while the recorded host child is live, not a zombie, still the child of this row's supervisor `pid`,
	 * and its OS start re-read now equals the recorded one. Absent otherwise, and from engines that predate it.
	 */
	readonly host?: HostChildRow;
}

/** What one prune removed, so a caller can report it instead of guessing. */
export interface PrunedDaemonState {
	/** Instance ids whose generation directory named a dead pid. */
	readonly generations: readonly string[];
	/** Session paths whose claim named a dead owner. */
	readonly claims: readonly string[];
	/** Whether the pointer itself named one of those dead generations. */
	readonly pointer: boolean;
}

export interface PruneOptions {
	/** Deterministic race seam: runs after the pointer was read and before it is removed. */
	readonly _test?: { readonly beforePointerRemoval?: () => Promise<void> };
}

/**
 * Drops every record of a generation that is no longer running: its directory, the pointer while it
 * still names it, and the session-path claims its pid published. A record that cannot be parsed is
 * LEFT - an ensure writing one right now must not be mistaken for a generation that ended.
 */
export async function pruneDeadGenerations(
	paths: HostDaemonPaths,
	options: PruneOptions = {},
): Promise<PrunedDaemonState> {
	await recoverStagedPointers(paths);
	const pointerText = await readFileOrUndefined(paths.pointerFile).catch(() => undefined);
	const pointer = parseJson(pointerText);
	const pointedAt = typeof pointer?.instance_id === "string" ? pointer.instance_id : undefined;
	const generations: string[] = [];
	for (const instanceId of await readdir(paths.generationsDir).catch(() => [] as string[])) {
		const record = parseJson(await readFileOrUndefined(generationPaths(paths, instanceId).pidFile));
		if (typeof record?.pid !== "number" || processIsLive(record.pid)) continue;
		if (await hostChildAlive(generationPaths(paths, instanceId))) continue;
		generations.push(instanceId);
	}
	// Claims end before the directories go: a prune cut short in between must not leave a claim whose generation
	// (and heartbeat) no longer exists to explain it.
	const claims = await endClaimsOfEndedGenerations(paths, new Set(generations));
	for (const instanceId of generations)
		await rm(generationPaths(paths, instanceId).dir, { recursive: true, force: true }).catch(() => undefined);
	// The pointer outliving its generation is what makes a client probe a socket nobody serves.
	const pointerNamesDead = pointerText !== undefined && pointedAt !== undefined && generations.includes(pointedAt);
	if (pointerNamesDead) await options._test?.beforePointerRemoval?.();
	const pointerRemoved = pointerNamesDead && (await removePointerIfUnchanged(paths, pointerText));
	return { generations, claims, pointer: pointerRemoved };
}

const STAGED_POINTER = /\.(prune|elect)-(\d+)-[^/]+\.tmp$/;

/**
 * Settles the staging files a prune or an election left when its process died between its rename and its link-back
 * (senpi#4139). A prune parks the pointer it read before deciding, so a parked pointer goes back when none stands:
 * this prune then judges it like any other. A prune removes the dead generation's directory before it parks, so a
 * parked pointer whose generation record is gone named that removed generation and is dropped, not restored: no later
 * prune could see that generation to remove the pointer again. A registration writes its generation record before its
 * pointer, so a pointer it renamed in always names a record that exists. A live writer's file is its own, still in
 * flight, and stays.
 */
async function recoverStagedPointers(paths: HostDaemonPaths): Promise<void> {
	const prefix = `${basename(paths.pointerFile)}.`;
	for (const name of await readdir(dirname(paths.pointerFile)).catch(() => [] as string[])) {
		if (!name.startsWith(prefix)) continue;
		const staged = STAGED_POINTER.exec(name);
		if (staged === null || processIsLive(Number(staged[2]))) continue;
		const file = join(dirname(paths.pointerFile), name);
		if (staged[1] === "prune" && (await namesRecordedGeneration(paths, file)))
			await link(file, paths.pointerFile).catch(() => undefined);
		await rm(file, { force: true }).catch(() => undefined);
	}
}

async function namesRecordedGeneration(paths: HostDaemonPaths, pointerFile: string): Promise<boolean> {
	const pointer = parseJson(await readFileOrUndefined(pointerFile).catch(() => undefined));
	const instanceId = pointer?.instance_id;
	if (typeof instanceId !== "string") return false;
	return (await readFileOrUndefined(generationPaths(paths, instanceId).pidFile).catch(() => undefined)) !== undefined;
}

/**
 * Removes the pointer only while it is still the one this prune read (senpi#1911). Prune runs outside the
 * ensure lock (`host status`), so a registration may have renamed a new pointer in since: the file is
 * moved aside atomically, compared, and a replacement is linked back unless an even newer one landed.
 */
async function removePointerIfUnchanged(paths: HostDaemonPaths, read: string): Promise<boolean> {
	const parked = `${paths.pointerFile}.prune-${process.pid}-${randomUUID()}.tmp`;
	const moved = await rename(paths.pointerFile, parked).then(
		() => true,
		() => false,
	);
	if (!moved) return false;
	const unchanged = (await readFileOrUndefined(parked).catch(() => undefined)) === read;
	if (!unchanged) await link(parked, paths.pointerFile).catch(() => undefined);
	await rm(parked, { force: true }).catch(() => undefined);
	return unchanged;
}

/**
 * Removes every claim whose owner is gone, and every claim of a generation in `ended` (being removed by the caller)
 * whose owner identity cannot be proven. Returns the session paths released. Every path that removes a generation
 * directory calls this first, so no generation leaves claims behind that its directory no longer explains.
 */
export async function endClaimsOfEndedGenerations(
	paths: HostDaemonDirectory,
	ended: ReadonlySet<string>,
): Promise<string[]> {
	const claims: string[] = [];
	for (const claim of await readSessionPathClaims(paths.reservationsDir)) {
		if (!(await claimEnded(claim.owner, ended))) continue;
		await rm(claim.file, { force: true }).catch(() => undefined);
		claims.push(claim.owner.sessionPath);
	}
	return claims;
}

/**
 * A claim ends with its owner's pid, or with the generation this prune just removed when the owner's identity
 * cannot be proven (desktop#3157: Windows hands the dead host child's pid to another process, and removing the
 * generation also removed the heartbeat that would have released the claim). Such an owner might only be frozen,
 * so its session file is fenced first; a fence that cannot be written keeps the claim.
 */
async function claimEnded(owner: SessionPathOwner, ended: ReadonlySet<string>): Promise<boolean> {
	const identity = await claimOwnerIdentity(owner);
	if (identity === "gone") return true;
	if (identity === "proven" || !ended.has(owner.instanceId)) return false;
	// Documented lazy boundary (AGENTS.md: inline dynamic imports only at documented lazy boundaries): the lifecycle
	// supervisor imports this module, and the fence module (whose writers read it synchronously) must stay out of its
	// startup graph (test/supervisor-import-graph.test.ts).
	return import("../../core/session-write-fence.ts")
		.then(({ advanceSessionFence }) => advanceSessionFence(owner.sessionPath))
		.then(
			() => true,
			() => false,
		);
}

/**
 * The host child the generation's supervisor recorded, only while one fresh observation proves the record still names
 * it: the pid's parent is the supervisor `supervisorPid`, it has not exited, and its OS start equals the recorded
 * `osStart`. A reused pid, a reparented or exited child, or a record without `osStart` yields nothing.
 */
async function liveHostChild(
	generation: HostGenerationPaths,
	supervisorPid: number,
): Promise<HostChildRow | undefined> {
	const record = await readJsonObject(generation.childPidFile);
	const pid = record?.pid;
	const osStart = record?.osStart;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof osStart !== "string") return undefined;
	const seen = await observeProcess(pid);
	return seen.kind === "present" && seen.ppid === supervisorPid && seen.osStart === osStart
		? { pid, osStart }
		: undefined;
}

function memoryOf(
	metrics: HostProcessMetrics,
): Pick<HostGenerationRow, "rss_mb" | "host_rss_mb" | "host_footprint_mb"> {
	return { rss_mb: metrics.rss_mb, host_rss_mb: metrics.host_rss_mb, host_footprint_mb: metrics.host_footprint_mb };
}

/**
 * Every generation of this daemon that is still running, newest ordinal last. A record naming a
 * dead pid is omitted rather than reported as history: `host status` answers who is alive now.
 * `includeDead` is for the reader that must not prune (`host status --all`): a dead record is then
 * reported as a row with `alive: false` instead of being dropped, so the stale state stays visible.
 */
export async function readGenerationRows(
	paths: HostDaemonDirectory,
	options: { readonly includeDead?: boolean } = {},
): Promise<readonly HostGenerationRow[]> {
	const pointer = parseJson(await readFileOrUndefined(paths.pointerFile).catch(() => undefined));
	const currentId = typeof pointer?.instance_id === "string" ? pointer.instance_id : undefined;
	const claims = await readSessionPathClaims(paths.reservationsDir);
	const rows: HostGenerationRow[] = [];
	for (const instanceId of await readdir(paths.generationsDir).catch(() => [] as string[])) {
		const record = parseJson(await readFileOrUndefined(generationPaths(paths, instanceId).pidFile));
		if (typeof record?.pid !== "number") continue;
		const alive = processIsLive(record.pid) || (await hostChildAlive(generationPaths(paths, instanceId))) === true;
		if (!alive && options.includeDead !== true) continue;
		const host = alive ? await liveHostChild(generationPaths(paths, instanceId), record.pid) : undefined;
		rows.push({
			instanceId,
			generation: typeof record.generation === "number" ? record.generation : 0,
			pid: record.pid,
			engineVersion: typeof record.engineVersion === "string" ? record.engineVersion : null,
			...(alive
				? memoryOf(await readHostProcessMetrics(record.pid))
				: { rss_mb: null, host_rss_mb: null, host_footprint_mb: null }),
			sessions: claims.filter((claim) => claim.owner.instanceId === instanceId).length,
			current: instanceId === currentId,
			alive,
			...(host === undefined ? {} : { host }),
		});
	}
	return rows.sort((left, right) => left.generation - right.generation);
}
