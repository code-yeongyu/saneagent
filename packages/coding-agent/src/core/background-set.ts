/**
 * The session's live background set (senpi#7862): detached eval cells and background bash sessions, the work that
 * keeps running after a turn ended. Both producers already publish it as `wake_source_state` snapshots; this is the
 * one projection of those snapshots RPC clients read (`list_background`, the `background_set` event).
 */

import type { WaitSourceItems } from "./lifecycle-wait-items.ts";

export type BackgroundItemKind = "eval_cell" | "bash_session";

export interface BackgroundItem {
	readonly kind: BackgroundItemKind;
	readonly id: string;
	readonly description: string;
	/** Epoch milliseconds; 0 when the producer did not say. */
	readonly startedAtMs: number;
}

export interface BackgroundSet {
	readonly items: readonly BackgroundItem[];
	/** Items past the per-source listing bound; they are still stopped by a background stop. */
	readonly omittedItems?: number;
}

/**
 * The wake sources whose items are the set. The source names are the producers' cross-package contract
 * (senpi-codemode's `SENPI_CODEMODE_WAKE_SOURCE`, the terminal builtin's background-session snapshot).
 */
const BACKGROUND_SOURCES: readonly (readonly [source: string, kind: BackgroundItemKind])[] = [
	["senpi-codemode", "eval_cell"],
	["terminal-background-sessions", "bash_session"],
];

export function isBackgroundSource(source: string): boolean {
	return BACKGROUND_SOURCES.some(([name]) => name === source);
}

/** Every item in start order (then kind and id), from each source's latest snapshot. */
export function projectBackgroundSet(itemsOf: (source: string) => WaitSourceItems | undefined): BackgroundSet {
	const items: BackgroundItem[] = [];
	let omittedItems = 0;
	for (const [source, kind] of BACKGROUND_SOURCES) {
		const detail = itemsOf(source);
		omittedItems += detail?.omittedItems ?? 0;
		for (const item of detail?.items ?? [])
			items.push({
				kind,
				id: item.id,
				description: item.description ?? item.id,
				startedAtMs: item.startedAtMs ?? 0,
			});
	}
	items.sort(
		(a, b) =>
			a.startedAtMs - b.startedAtMs || a.kind.localeCompare(b.kind) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
	return omittedItems > 0 ? { items, omittedItems } : { items };
}
