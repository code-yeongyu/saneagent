import { statSync } from "node:fs";

export interface CachedInterpreterProbe {
	readonly version: string;
}

export type ProbeRunOutcome =
	| { readonly ok: true; readonly version: string }
	| { readonly ok: false; readonly detail: string };

export interface InterpreterProbeCache {
	peek(resolvedPath: string, args: readonly string[]): CachedInterpreterProbe | undefined;
	getOrProbe(
		resolvedPath: string,
		args: readonly string[],
		probe: () => Promise<ProbeRunOutcome>,
	): Promise<ProbeRunOutcome>;
}

interface CacheSlot {
	readonly pending: Promise<ProbeRunOutcome>;
	resolved?: CachedInterpreterProbe;
}

export function createInterpreterProbeCache(): InterpreterProbeCache {
	const entries = new Map<string, CacheSlot>();

	return {
		peek(resolvedPath, args) {
			const key = cacheKey(resolvedPath, args);
			if (key === undefined) return undefined;
			return entries.get(key)?.resolved;
		},
		getOrProbe(resolvedPath, args, probe) {
			const key = cacheKey(resolvedPath, args);
			if (key === undefined) return probe();
			const existing = entries.get(key);
			if (existing !== undefined) return existing.pending;
			const slot: CacheSlot = {
				pending: probe().then(
					(result) => {
						if (result.ok) {
							slot.resolved = { version: result.version };
						} else if (entries.get(key) === slot) {
							entries.delete(key);
						}
						return result;
					},
					(error) => {
						if (entries.get(key) === slot) entries.delete(key);
						throw error;
					},
				),
			};
			entries.set(key, slot);
			return slot.pending;
		},
	};
}

export const defaultInterpreterProbeCache: InterpreterProbeCache = createInterpreterProbeCache();

function cacheKey(resolvedPath: string, args: readonly string[]): string | undefined {
	try {
		const mtimeMs = statSync(resolvedPath).mtimeMs;
		return `${resolvedPath}\0${args.join("\0")}\0${mtimeMs}`;
	} catch {
		return undefined;
	}
}
