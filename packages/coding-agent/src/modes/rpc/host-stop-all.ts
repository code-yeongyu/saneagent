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
import { readGenerationRows } from "./host-generations.ts";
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
 * Whether any live generation still claims a session. The public socket reaches only the current generation, so a
 * superseded one is judged by the session claims it published in `reservations/`, which need no answer from it.
 */
export async function anyGenerationClaimsSessions(paths: HostDaemonPaths): Promise<boolean> {
	return (await readGenerationRows(paths)).some((row) => row.sessions > 0);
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
