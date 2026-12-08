import { accessSync, existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { automountTriggerPathSync } from "@code-yeongyu/senpi-machine-ops";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type MovedPath, readJsonFileSync } from "./breadcrumb-trust.ts";
import { currentPathPlatform, type PathPlatform } from "./path-match.ts";
import { failedReply, movedPathWalk, type ResolverStep } from "./walk.ts";

export { type MovedPath } from "./breadcrumb-trust.ts";

/**
 * A Windows network root (`\\host\share`, `//host/share`, `\\?\UNC\host`): any probe of it opens SMB to that host
 * and can block for minutes (senpi#3404), so such a path is judged by its text alone. Device paths (`\\?\C:\`,
 * `\\.\pipe`) are local.
 */
export function networkRoot(path: string, platform: PathPlatform): boolean {
	return platform === "win32" && /^(?:\\\\\?\\UNC\\|[\\/]{2}(?![?.][\\/]))/i.test(path);
}

/** The path a step would probe names no file here: a network root, or a path under an unmounted automount trigger. */
export function offThisMachine(step: ResolverStep, platform: PathPlatform = currentPathPlatform()): boolean {
	const probed = step.op === "json" ? step.file : step.op === "home" ? undefined : step.path;
	return probed !== undefined && (networkRoot(probed, platform) || automountTriggerPathSync(probed) !== undefined);
}

/** Realpath of the deepest existing ancestor plus the missing tail, so every spelling of a path compares equal. */
function canonicalPath(path: string): string {
	const missing: string[] = [];
	let existing = resolve(path);
	while (!existsSync(existing)) {
		const parent = dirname(existing);
		if (parent === existing) return resolve(path);
		missing.unshift(basename(existing));
		existing = parent;
	}
	return join(realpathSync(existing), ...missing);
}

/**
 * Whether `path` exists, as the async probe answers it (sixth review LOW-3): `false` only for ENOENT and ENOTDIR,
 * `undefined` for any other error, so an unreadable `.git` keeps the remembered re-used answer instead of overwriting it.
 */
function pathExistsSync(path: string): boolean | undefined {
	try {
		accessSync(path);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		return code === "ENOENT" || code === "ENOTDIR" ? false : undefined;
	}
}

function answer(step: ResolverStep, platform: PathPlatform): unknown {
	// A path under an unmounted automount names nothing on this machine; any probe of it would park this thread (senpi#4565).
	if (offThisMachine(step, platform)) return failedReply(step);
	try {
		if (step.op === "canonical") return canonicalPath(step.path);
		if (step.op === "json") return readJsonFileSync(step.file);
		if (step.op === "home") return realpathSync(homedir());
		if (step.op === "folder") return (step.follow ? statSync : lstatSync)(step.path);
		return pathExistsSync(step.path);
	} catch {
		return failedReply(step);
	}
}

/**
 * Synchronous resolution, only for callers that are synchronous themselves and hold one session path: the registry
 * open, session-holder claims and schedule delivery (senpi#2898). Tool calls use `createMovedPathProbe`, which never
 * blocks the session loop. Both drive the same walk (`walk.ts`).
 *
 * Bound, per hop (at most `MAX_HOPS`): canonicalizing the one path; one O_NOFOLLOW open of at most 64 KiB per
 * ancestor directory's breadcrumb; and, only for a breadcrumb listing this path whose `movedTo` lies under the user's
 * home, one `stat` of the breadcrumb's folder, one such open of that home's marker and one `.git` existence check.
 */
export function findMovedPath(path: string, platform: PathPlatform = currentPathPlatform()): MovedPath | undefined {
	const walk = movedPathWalk(path, platform);
	let step = walk.next();
	while (!step.done) step = walk.next(answer(step.value, platform));
	return step.value;
}

export function resolveMovedPath(path: string): string {
	return findMovedPath(path)?.mappedPath ?? path;
}
