/**
 * The session activity contract every occupancy decision shares.
 *
 * "Busy" means work the session OWNS that must outlive an idle-eviction
 * decision - not merely a streaming turn. There are exactly two registration
 * points for a new activity source:
 *
 * - in-session work reports a field on `SessionActivitySnapshot` (agent run,
 *   bash, compaction, the session-work barrier);
 * - work owned by an extension publishes a `wake_source_state` event with a
 *   non-zero `activeCount` (background terminal jobs, terminal monitors,
 *   loop-guard holds), which `WakeSourceTracker` folds into the same predicate.
 *
 * Callers (the shared RPC host's occupancy sweep, and anything else deciding
 * whether a session may be torn down) MUST consult `isSessionBusySnapshot()` /
 * `AgentSession.isSessionBusy` instead of testing individual flags, so a source
 * added later cannot be silently missed by one call site.
 */

import { normalizeWaitItems, type WaitSourceItems, wakeSourceItems } from "./lifecycle-wait-items.ts";

/** Live counts of extension-published wake sources, keyed by source name. */
export class WakeSourceTracker {
	private readonly counts = new Map<
		string,
		WaitSourceItems & {
			readonly activeCount: number;
			readonly restorableCount: number;
			readonly kind: "children" | "background";
		}
	>();

	/**
	 * Folds one `wake_source_state` payload in. Unknown shapes are ignored: a
	 * malformed publisher must never flip a session to "idle" by accident.
	 */
	observe(data: unknown): void {
		if (typeof data !== "object" || data === null) return;
		if (!("source" in data) || !("activeCount" in data)) return;
		const { source, activeCount } = data;
		if (typeof source !== "string" || source.length === 0) return;
		if (typeof activeCount !== "number" || !Number.isFinite(activeCount)) return;
		const restorable = "restorableCount" in data ? data.restorableCount : undefined;
		if (activeCount > 0)
			this.counts.set(source, {
				activeCount,
				restorableCount:
					typeof restorable === "number" && Number.isFinite(restorable)
						? Math.min(activeCount, Math.max(0, restorable))
						: 0,
				kind: "kind" in data && data.kind === "children" ? "children" : "background",
				...normalizeWaitItems(wakeSourceItems(data)),
			});
		else this.counts.delete(source);
	}

	/** Whether any published source currently reports live work. */
	get hasActive(): boolean {
		return this.counts.size > 0;
	}

	/** The latest item list `source` published, while it reports live work. */
	itemsOf(source: string): WaitSourceItems | undefined {
		return this.counts.get(source);
	}

	/** Sources reporting live work, for diagnostics. */
	get activeSources(): readonly string[] {
		return [...this.counts.keys()];
	}

	/** Sources holding live work a reopen of the session would not bring back (senpi#3872). */
	get unrestorableSources(): readonly string[] {
		return [...this.counts].filter(([, state]) => state.activeCount > state.restorableCount).map(([name]) => name);
	}

	get sourceCounts(): Readonly<Record<string, number>> {
		return Object.fromEntries(Array.from(this.counts, ([name, state]) => [name, state.activeCount]));
	}

	/** Live obligation counts; publishers without a kind remain background work. */
	get activeCounts(): { readonly children: number; readonly background: number } {
		let children = 0;
		let background = 0;
		for (const record of this.counts.values()) {
			switch (record.kind) {
				case "children":
					children += record.activeCount;
					break;
				case "background":
					background += record.activeCount;
					break;
				default:
					record.kind satisfies never;
			}
		}
		return { children, background };
	}
}

/** In-session activity signals. Every field means "work that must not be evicted". */
export interface SessionActivitySnapshot {
	/** An agent run or post-run continuation is active. */
	readonly isStreaming: boolean;
	/** A bash command owned by this session is running. */
	readonly isBashRunning: boolean;
	/** Compaction or branch summarization is running. */
	readonly isCompacting: boolean;
	/** The session-work barrier holds deferred work (queued continuations, rebinds). */
	readonly hasSessionWork: boolean;
	/** An extension-published wake source reports live work. */
	readonly hasActiveWakeSource: boolean;
}

/** The complete session-owned activity predicate. */
export function isSessionBusySnapshot(snapshot: SessionActivitySnapshot): boolean {
	return (
		snapshot.isStreaming ||
		snapshot.isBashRunning ||
		snapshot.isCompacting ||
		snapshot.hasSessionWork ||
		snapshot.hasActiveWakeSource
	);
}
