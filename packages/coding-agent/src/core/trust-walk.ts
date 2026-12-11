import { existsSync, lstatSync, readFileSync } from "node:fs";
import { access, lstat, readFile, realpath } from "node:fs/promises";
import { canonicalizePath } from "../utils/paths.ts";

/**
 * Filesystem walks written once as generators that yield the questions they need answered; `runSync` serves the
 * terminal's synchronous callers and `runAsync` the RPC path, which must not block the shared host (senpi#6185).
 * One walk, two drivers, so what an RPC client is told cannot drift from what the terminal decides. A walk that only
 * looks at folders (`FolderProbe`) runs under `runSync`; one that also reads a file needs `runReadingSync`, which the
 * RPC session path never calls.
 */
export type FolderProbe =
	| { readonly kind: "exists"; readonly path: string }
	| { readonly kind: "lstat"; readonly path: string }
	| { readonly kind: "realpath"; readonly path: string };
export type Probe = FolderProbe | { readonly kind: "read"; readonly path: string };

/** What `lstat` reports without following a link; undefined when the path is missing or unreadable. */
export interface EntryStat {
	readonly isDirectory: boolean;
	readonly uid: number;
	readonly mode: number;
}

/**
 * `exists` answers a boolean, `lstat` an `EntryStat`, `read` the UTF-8 text, `realpath` the real path; undefined when
 * unreadable or unresolvable.
 */
export type Answer = boolean | EntryStat | string | undefined;
export type Walk<T, P extends Probe = Probe> = Generator<P, T, Answer>;

export function* exists(path: string): Walk<boolean, FolderProbe> {
	return (yield { kind: "exists", path }) === true;
}

export function* lstatEntry(path: string): Walk<EntryStat | undefined, FolderProbe> {
	const stat = yield { kind: "lstat", path };
	return typeof stat === "object" ? stat : undefined;
}

export function* readText(path: string): Walk<string | undefined> {
	const text = yield { kind: "read", path };
	return typeof text === "string" ? text : undefined;
}

/** The real path of `path`, or `path` itself when it cannot be resolved (as `canonicalizePath`). */
export function* realPath(path: string): Walk<string, FolderProbe> {
	const real = yield { kind: "realpath", path };
	return typeof real === "string" ? real : path;
}

function entryStat(stat: { isDirectory(): boolean; uid: number; mode: number }): EntryStat {
	return { isDirectory: stat.isDirectory(), uid: stat.uid, mode: stat.mode };
}

function answerSync(probe: FolderProbe): Answer {
	if (probe.kind === "exists") return existsSync(probe.path);
	if (probe.kind === "realpath") return canonicalizePath(probe.path);
	try {
		return entryStat(lstatSync(probe.path));
	} catch {
		return undefined;
	}
}

function answerReadingSync(probe: Probe): Answer {
	if (probe.kind !== "read") return answerSync(probe);
	try {
		return readFileSync(probe.path, "utf8");
	} catch {
		return undefined;
	}
}

async function answerAsync(probe: Probe): Promise<Answer> {
	if (probe.kind === "exists") {
		return access(probe.path).then(
			() => true,
			() => false,
		);
	}
	if (probe.kind === "read") return readFile(probe.path, "utf8").catch(() => undefined);
	if (probe.kind === "realpath") return realpath(probe.path).catch(() => undefined);
	return lstat(probe.path).then(entryStat, () => undefined);
}

export function runSync<T>(walk: Walk<T, FolderProbe>): T {
	let step = walk.next();
	while (!step.done) step = walk.next(answerSync(step.value));
	return step.value;
}

export function runReadingSync<T>(walk: Walk<T>): T {
	let step = walk.next();
	while (!step.done) step = walk.next(answerReadingSync(step.value));
	return step.value;
}

export async function runAsync<T>(walk: Walk<T>): Promise<T> {
	let step = walk.next();
	while (!step.done) step = walk.next(await answerAsync(step.value));
	return step.value;
}
