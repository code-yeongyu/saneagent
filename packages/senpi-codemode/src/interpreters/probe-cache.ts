import { statSync } from "node:fs";
import type { InterpreterDetection } from "./detect.ts";

export interface InterpreterProbeCache {
	peek(resolvedPath: string, args: readonly string[]): InterpreterDetection | undefined;
	getOrProbe(
		resolvedPath: string,
		args: readonly string[],
		probe: () => Promise<InterpreterDetection>,
	): Promise<InterpreterDetection>;
}

interface CacheSlot {
	readonly pending: Promise<InterpreterDetection>;
	resolved?: InterpreterDetection;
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
				pending: probe().then((result) => {
					slot.resolved = result;
					return result;
				}),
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
