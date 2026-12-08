import { DEFAULT_MAX_BYTES } from "../truncate.ts";
import type { GrepEngineMatch } from "./engine.ts";

export interface ContentPage {
	matches: GrepEngineMatch[];
	fileMatches: Array<{ path: string; count: number | null }>;
	perFileLimitReached: boolean;
	totalLimitReached: boolean;
}

/** Deals a content page round-robin across its files under the per-file cap, the page limit and the byte budget. */
export function admitContent(
	rows: GrepEngineMatch[],
	{ limit, cap, before, after }: { limit: number; cap: number; before: number; after: number },
): ContentPage {
	const groups = new Map<string, GrepEngineMatch[]>();
	for (const row of rows)
		if (!row.isContext) {
			const group = groups.get(row.path) ?? [];
			group.push(row);
			groups.set(row.path, group);
		}
	const admitted = new Set<GrepEngineMatch>();
	for (let round = 0; round < cap && admitted.size < limit; round++) {
		for (const group of groups.values()) {
			if (group[round] && admitted.size < limit) admitted.add(group[round]);
		}
	}
	const perFileLimitReached = [...groups.values()].some((group) => group.length > cap);
	let totalLimitReached =
		[...groups.values()].reduce((n, group) => n + Math.min(cap, group.length), 0) > admitted.size;
	// Context belongs only to admitted matches, not to discarded matches from the second phase.
	let matches = rows.filter(
		(row) =>
			admitted.has(row) ||
			(row.isContext &&
				[...admitted].some(
					(match) => match.path === row.path && row.line >= match.line - before && row.line <= match.line + after,
				)),
	);
	let bytes = 0;
	matches = matches.filter((row) => {
		bytes += Buffer.byteLength(`${row.path}\n${row.line}: ${row.text}\n`);
		if (bytes > DEFAULT_MAX_BYTES - 2048) {
			totalLimitReached = true;
			return false;
		}
		return true;
	});
	const counts = new Map<string, number>();
	for (const row of matches) if (!row.isContext) counts.set(row.path, (counts.get(row.path) ?? 0) + 1);
	return {
		matches: matches.filter((row) => counts.has(row.path)),
		fileMatches: [...counts].map(([path, count]) => ({ path, count })),
		perFileLimitReached,
		totalLimitReached,
	};
}
