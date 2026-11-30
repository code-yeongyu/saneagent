import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { CONFIG_DIR_NAME, DISPLAY_VERSION } from "../config.ts";
import type { ExtensionFlag } from "../core/extensions/types.ts";

const CACHE_FILE_VERSION = 1;
const MAX_CACHED_SCOPES = 8;
/** Coarse filesystem clocks (FAT's 2 s, HFS+'s 1 s) can hide a later write inside the stamped tick. */
const RACY_TIMESTAMP_MS = 2_000;

export interface HelpFlagsScope {
	readonly cwd: string;
	readonly agentDir: string;
	readonly cliExtensionPaths: readonly string[];
	readonly noExtensions: boolean;
	readonly projectTrusted: boolean;
}

/**
 * How the cache reads an input's timestamps and size. Production uses `statSync`; a test passes a stat that reports
 * the frozen timestamps of a coarse filesystem clock (senpi#4561).
 */
export type StatInput = (path: string) => Stats;

interface InputStamp {
	readonly path: string;
	readonly state: string;
	/** Content digest, kept only for an input changed too recently for its timestamps to be trusted. */
	readonly content?: string;
}

interface CachedScope {
	readonly writtenAt: number;
	readonly appVersion: string;
	readonly inputs: readonly InputStamp[];
	readonly flags: readonly ExtensionFlag[];
}

interface CacheFile {
	readonly version: number;
	readonly scopes: Record<string, CachedScope>;
}

function cachePath(agentDir: string): string {
	return join(agentDir, "cache", "help-flags.json");
}

function scopeKey(scope: HelpFlagsScope): string {
	const material = [
		scope.cwd,
		scope.noExtensions ? "no-extensions" : "extensions",
		scope.projectTrusted ? "trusted" : "untrusted",
		...scope.cliExtensionPaths,
	].join("\u0000");
	return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

/**
 * A path's identity for cache validation. Directories carry their inode, mtime and ctime, which
 * change when an extension file is added or removed inside them; files also carry their size, so
 * an in-place upgrade of a bundled plugin invalidates the entry it produced. ctime moves on every
 * write and cannot be set back from userland, so restoring an old mtime does not hide an edit
 * (senpi#4561).
 */
function stamp(path: string, stat: StatInput): string {
	try {
		const stats = stat(path);
		const identity = `${stats.ino}:${stats.mtimeMs}:${stats.ctimeMs}`;
		return stats.isDirectory() ? `d:${identity}` : `f:${identity}:${stats.size}`;
	} catch {
		return "absent";
	}
}

/**
 * The content of an input whose newest timestamp falls within the racy window of the cache write
 * (git's "racy clean" rule): a change in the same coarse tick leaves every timestamp unchanged, so
 * such an entry is validated by content. Settled inputs pay nothing on the cache-hit path.
 */
function racyContent(path: string, now: number, stat: StatInput): string | undefined {
	try {
		const stats = stat(path);
		if (now - Math.max(stats.mtimeMs, stats.ctimeMs) > RACY_TIMESTAMP_MS) return undefined;
		return contentDigest(path, stat);
	} catch {
		return undefined;
	}
}

function contentDigest(path: string, stat: StatInput): string | undefined {
	try {
		const bytes = stat(path).isDirectory() ? readdirSync(path).sort().join("\u0000") : readFileSync(path);
		return createHash("sha256").update(bytes).digest("hex");
	} catch {
		return undefined;
	}
}

function discoveryInputs(scope: HelpFlagsScope, extensionPaths: readonly string[]): string[] {
	const paths = new Set<string>([
		join(scope.agentDir, "settings.json"),
		join(scope.agentDir, "extensions"),
		join(scope.agentDir, "trust.json"),
		join(scope.cwd, CONFIG_DIR_NAME, "settings.json"),
		join(scope.cwd, CONFIG_DIR_NAME, "extensions"),
	]);
	for (const path of extensionPaths) {
		if (!isAbsolute(path)) continue;
		paths.add(path);
		paths.add(dirname(path));
	}
	for (const path of scope.cliExtensionPaths) {
		if (!isAbsolute(path)) continue;
		paths.add(path);
	}
	return [...paths].sort();
}

function readCacheFile(agentDir: string): CacheFile | undefined {
	try {
		const parsed = JSON.parse(readFileSync(cachePath(agentDir), "utf8")) as CacheFile;
		if (parsed.version !== CACHE_FILE_VERSION || typeof parsed.scopes !== "object" || parsed.scopes === null) {
			return undefined;
		}
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * Flags a previous run resolved for this exact scope, or `undefined` when anything that feeds
 * extension discovery changed. Never throws: a help screen must not depend on its own cache.
 */
export function readHelpFlagsCache(scope: HelpFlagsScope, stat: StatInput = statSync): ExtensionFlag[] | undefined {
	const cached = readCacheFile(scope.agentDir)?.scopes[scopeKey(scope)];
	if (!cached || cached.appVersion !== DISPLAY_VERSION || !Array.isArray(cached.inputs)) return undefined;
	for (const input of cached.inputs) {
		if (stamp(input.path, stat) !== input.state) return undefined;
		if (input.content !== undefined && contentDigest(input.path, stat) !== input.content) return undefined;
	}
	return [...cached.flags];
}

/**
 * Record the flags a full extension load produced. Failure is silent by contract: this runs on
 * the startup path, where a cache write must never be the reason a launch fails.
 */
export function writeHelpFlagsCache(options: {
	readonly scope: HelpFlagsScope;
	readonly flags: readonly ExtensionFlag[];
	readonly extensionPaths: readonly string[];
	readonly stat?: StatInput;
}): void {
	const { scope, flags, extensionPaths, stat = statSync } = options;
	try {
		const existing = readCacheFile(scope.agentDir);
		const scopes: Record<string, CachedScope> = { ...(existing?.scopes ?? {}) };
		const writtenAt = Date.now();
		scopes[scopeKey(scope)] = {
			writtenAt,
			appVersion: DISPLAY_VERSION,
			inputs: discoveryInputs(scope, extensionPaths).map((path) => {
				const content = racyContent(path, writtenAt, stat);
				const state = stamp(path, stat);
				return content === undefined ? { path, state } : { path, state, content };
			}),
			flags: [...flags],
		};
		const keptEntries = Object.entries(scopes)
			.sort(([, left], [, right]) => right.writtenAt - left.writtenAt)
			.slice(0, MAX_CACHED_SCOPES);
		const file: CacheFile = { version: CACHE_FILE_VERSION, scopes: Object.fromEntries(keptEntries) };
		const target = cachePath(scope.agentDir);
		mkdirSync(dirname(target), { recursive: true });
		const temporary = `${target}.${process.pid}.tmp`;
		writeFileSync(temporary, JSON.stringify(file), { mode: 0o600 });
		try {
			renameSync(temporary, target);
		} catch (error) {
			if (existsSync(temporary)) rmSync(temporary, { force: true });
			throw error;
		}
	} catch {
		return;
	}
}
