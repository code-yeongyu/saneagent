/**
 * `host stop --all`: every live generation of one endpoint, not only the one the pointer names (senpi#8511).
 *
 * After a handoff under load a predecessor can outlive its drain beside the successor, holding gigabytes of sessions
 * no client reaches. A plain stop proves and signals the pointer's generation, so on the incident host it stopped the
 * fresh successor and left the predecessor running. This stop reads every generation record, proves each one the same
 * way a plain stop proves its owner (pid + recorded start time, this endpoint), and signals each proven one. A record
 * nobody can prove is never signalled (I1); it is reported as `unproven` so the operator sees what is left.
 */
import { generationPaths, type HostDaemonPaths } from "./host-daemon-paths.ts";
import { provenOwner, readGenerationRegistration, releaseGeneration } from "./host-daemon-registration.ts";
import { type HostGenerationRow, readGenerationRows } from "./host-generations.ts";
import { writeStopIntent } from "./host-stop-intent.ts";

export interface StoppedGeneration {
	readonly instanceId: string;
	readonly pid: number;
	/** The generation the pointer named: the one serving the public socket when the stop began. */
	readonly current: boolean;
}

export interface StopAllResult {
	readonly action: "stopped_all";
	/** Every generation that was signalled, oldest first. */
	readonly stopped: readonly StoppedGeneration[];
	/** Live generations whose identity could not be proven: left running, never signalled. */
	readonly unproven: readonly { readonly instanceId: string; readonly pid: number }[];
}

/**
 * The occupancy gate of an unforced `stop --all`: every target generation must be PROVEN empty, or the stop refuses.
 *
 * A published claim proves a generation occupied (`sessions_live`). Nothing proves one empty except the current
 * generation answering a count of zero through the public socket: claims are best-effort (an open proceeds when its
 * publication fails, and an unreadable `reservations/` reads as no claims), and a superseded generation cannot be
 * asked at all. So a superseded generation, or a current one that does not answer, is `sessions_unknown` - never
 * empty (review of senpi#8512). Only `force` stops what cannot be proven empty.
 */
export function allGenerationsOccupancy(
	rows: readonly Pick<HostGenerationRow, "current" | "sessions">[],
	currentAnswered: boolean,
	currentSessions: number | undefined,
): "sessions_live" | "sessions_unknown" | undefined {
	if (rows.some((row) => row.sessions > 0) || (currentSessions ?? 0) > 0) return "sessions_live";
	if (rows.some((row) => !row.current)) return "sessions_unknown";
	if (!currentAnswered || currentSessions === undefined) return rows.length === 0 ? undefined : "sessions_unknown";
	return undefined;
}

/**
 * Signals every proven live generation of this endpoint. The caller holds the ensure lock and has already refused an
 * occupied endpoint (every generation, not only the current one) unless forced.
 */
export async function stopAllGenerations(
	paths: HostDaemonPaths,
	socket: string,
	options: { readonly immediate?: boolean; readonly signal: (pid: number, signal: NodeJS.Signals) => boolean },
): Promise<StopAllResult> {
	const stopped: StoppedGeneration[] = [];
	const unproven: { instanceId: string; pid: number }[] = [];
	for (const row of await readGenerationRows(paths)) {
		const owner = await provenOwner(await readGenerationRegistration(paths, row.instanceId), socket);
		if (owner === undefined) {
			unproven.push({ instanceId: row.instanceId, pid: row.pid });
			continue;
		}
		await writeStopIntent(generationPaths(paths, owner.instanceId), {
			sender: { pid: process.pid, kind: "stop" },
			targetPid: owner.pid,
			reason: "operator_stop_all",
			signal: "SIGTERM",
			at: new Date().toISOString(),
			...(options.immediate === true ? { immediate: true } : {}),
		});
		// As for a single stop: only a generation that was already gone has its records released here.
		if (!options.signal(owner.pid, "SIGTERM"))
			await releaseGeneration(paths, { instanceId: owner.instanceId, pid: owner.pid });
		stopped.push({ instanceId: owner.instanceId, pid: owner.pid, current: row.current });
	}
	return { action: "stopped_all", stopped, unproven };
}
