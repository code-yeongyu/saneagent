/** The `terminal-monitors` wake source: the live watches, and how many of them a reopen of the session re-arms. */

import type { ExtensionAPI } from "../../types.ts";
import { WAKE_SOURCE_STATE_EVENT } from "../monitor-state-event.ts";
import type { MonitorSnapshotEntry } from "./monitor-registry.ts";
import type { PersistenceState } from "./restore-session.ts";

/**
 * Persistent watches survive an unload only while this generation's manifest writer is bound (it holds the lease) and
 * its writes succeed: `stopPersistence` then records them suspended and the reopen re-arms them (senpi#3872). Without a
 * writer they sit in memory only (a foreign lease holder, a failed acquire, the lazy window before the first bind).
 */
export function monitorsDurable(state: Pick<PersistenceState, "manifestWriter">): boolean {
	return state.manifestWriter !== null && state.manifestWriter.persistFailure === undefined;
}

export function monitorWakeState(snapshot: readonly MonitorSnapshotEntry[], durable: boolean) {
	return {
		source: "terminal-monitors",
		activeCount: snapshot.length,
		restorableCount: durable ? snapshot.filter((entry) => entry.persistent).length : 0,
		monitors: snapshot.map((entry) => ({
			id: entry.monitorId ?? entry.id,
			description: entry.description,
			startedAtMs: entry.startedAtMs,
		})),
	};
}

export function emitMonitorWakeState(
	pi: ExtensionAPI,
	snapshot: readonly MonitorSnapshotEntry[],
	durable: boolean,
): void {
	const wake = monitorWakeState(snapshot, durable);
	pi.events?.emit(WAKE_SOURCE_STATE_EVENT, wake);
	pi.rpc?.emit(WAKE_SOURCE_STATE_EVENT, wake);
}

/** Re-publish the monitor wake source when only the durability of the live watches changed. */
export function publishMonitorWakeState(pi: ExtensionAPI, state: PersistenceState): void {
	if (state.bundle !== null) emitMonitorWakeState(pi, state.bundle.monitors.snapshot(), monitorsDurable(state));
}
