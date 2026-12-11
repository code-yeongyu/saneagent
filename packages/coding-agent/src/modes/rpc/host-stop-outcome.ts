import { isIdentityRefusal, probeOrIdentityRefusal } from "./host-identity-refusal.ts";
import { HOST_EXIT_OK, HOST_EXIT_REFUSED, HOST_PROBE_TIMEOUT_MS, type HostOutcome, refusal } from "./host-outcome.ts";
import { probeProtocolInfo } from "./host-probe.ts";
import type { HostRequest, HostTarget } from "./host-runner.ts";
import { readSessionCounts } from "./host-status.ts";
import { occupancyRefusal, staleStopGeneration, stopAllHosts, stopHost } from "./host-stop.ts";

/**
 * `stop --all` (senpi#8511): every proven generation is signalled and named. A generation left running because its
 * identity could not be proven makes the answer a refusal, so a caller never reads "done" while one is still alive.
 */
async function stopAllOutcome(request: Extract<HostRequest, { action: "stop" }>): Promise<HostOutcome> {
	const { target, force, immediate } = request;
	const result = await stopAllHosts({ ...target, force, ...(immediate === true && { immediate }) });
	if (result.action === "refuse")
		return refusal("refuse", undefined, { reason: result.reason, socket: target.socket });
	const payload = { ...result, socket: target.socket };
	if (result.unproven.length === 0) return { exitCode: HOST_EXIT_OK, payload };
	return refusal("refuse", undefined, { ...payload, reason: "unknown_owner" });
}

/** A host the runner's own reads could not prove: a typed refusal, never a host_error. */
export function identityRefusal(
	target: HostTarget,
	refused: { readonly refused: string; readonly detail: string },
): HostOutcome {
	return refusal("refuse", undefined, { reason: refused.refused, socket: target.socket, detail: refused.detail });
}

/**
 * A hard stop ends every session the daemon holds, including the ones other clients are attached to,
 * so it is gated on the host's own count and refuses with those counts rather than a bare "busy".
 * A DRAIN ends no work - the host stops accepting and leaves when it is empty - so it is never gated.
 * Conditional drains have no client census: only the child can decide and close admission atomically.
 */
export async function stopOutcome(request: Extract<HostRequest, { action: "stop" }>): Promise<HostOutcome> {
	const { target, drain, force, immediate, instanceId, waitMs } = request;
	if (request.ifIdle === true) {
		const result = await stopHost({ ...target, drain, instanceId, waitMs, ifIdle: true });
		return { exitCode: result.action === "refuse" ? HOST_EXIT_REFUSED : HOST_EXIT_OK, payload: { ...result } };
	}
	if (request.all === true) return stopAllOutcome(request);
	if (request.expectedGeneration !== undefined) {
		const stale = await staleStopGeneration(target.socket, target.agentDir, request.expectedGeneration);
		if (stale !== undefined) return refusal("refuse", undefined, { reason: stale.reason, socket: target.socket });
	}
	// The runner's own reads prove the host first: one that cannot be proven is a typed refusal, never a host_error.
	const host = await probeOrIdentityRefusal(() => probeProtocolInfo(target.socket, HOST_PROBE_TIMEOUT_MS));
	if (isIdentityRefusal(host)) return identityRefusal(target, host);
	// `null` when the host did not answer its count: unknown, never an empty host (senpi#7132).
	const sessions = (await readSessionCounts(target.socket, true)) ?? null;
	const occupancy = sessions === null ? undefined : sessions.foreign_attached + sessions.foreign_retained;
	const occupied = occupancyRefusal(drain || force, host !== undefined, occupancy);
	if (occupied !== undefined) {
		return refusal("refuse", host, { reason: occupied.reason, socket: target.socket, sessions });
	}
	const result = await stopHost({
		socket: target.socket,
		agentDir: target.agentDir,
		drain,
		force,
		...(immediate === true && { immediate }),
		...(request.expectedGeneration !== undefined && { expectedGeneration: request.expectedGeneration }),
		...(instanceId !== undefined && { instanceId }),
		...(waitMs !== undefined && { waitMs }),
	});
	if (result.action === "refuse") {
		return refusal("refuse", host, { reason: result.reason, socket: target.socket, sessions });
	}
	return {
		exitCode: HOST_EXIT_OK,
		payload: {
			action: result.action,
			socket: target.socket,
			pid: result.pid,
			...("instanceId" in result && result.instanceId !== undefined && { instanceId: result.instanceId }),
			...("exited" in result && result.exited !== undefined && { exited: result.exited }),
			sessions,
		},
	};
}
