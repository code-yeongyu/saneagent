import { existsSync, lstatSync, readFileSync } from "node:fs";
import { access, lstat, readFile } from "node:fs/promises";

/**
 * Filesystem walks written once as generators that yield the questions they need answered; `runSync` serves the
 * terminal's synchronous callers and `runAsync` the RPC path, which must not block the shared host (senpi#6185).
 * One walk, two drivers, so what an RPC client is told cannot drift from what the terminal decides.
 */
export type Probe =
	| { readonly kind: "exists"; readonly path: string }
	| { readonly kind: "lstat"; readonly path: string }
	| { readonly kind: "read"; readonly path: string };

/** What `lstat` reports without following a link; undefined when the path is missing or unreadable. */
export interface EntryStat {
	readonly isDirectory: boolean;
	readonly uid: number;
	readonly mode: number;
}

/** `exists` answers a boolean, `lstat` an `EntryStat`, `read` the UTF-8 text; undefined when unreadable. */
export type Answer = boolean | EntryStat | string | undefined;
export type Walk<T> = Generator<Probe, T, Answer>;

export function* exists(path: string): Walk<boolean> {
	return (yield { kind: "exists", path }) === true;
}

export function* lstatEntry(path: string): Walk<EntryStat | undefined> {
	const stat = yield { kind: "lstat", path };
	return typeof stat === "object" ? stat : undefined;
}

export function* readText(path: string): Walk<string | undefined> {
	const text = yield { kind: "read", path };
	return typeof text === "string" ? text : undefined;
}

function entryStat(stat: { isDirectory(): boolean; uid: number; mode: number }): EntryStat {
	return { isDirectory: stat.isDirectory(), uid: stat.uid, mode: stat.mode };
}

function answerSync(probe: Probe): Answer {
	if (probe.kind === "exists") return existsSync(probe.path);
	if (probe.kind === "read") {
		try {
			return readFileSync(probe.path, "utf8");
		} catch {
			return undefined;
		}
	}
	try {
		return entryStat(lstatSync(probe.path));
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
	return lstat(probe.path).then(entryStat, () => undefined);
}

export function runSync<T>(walk: Walk<T>): T {
	let step = walk.next();
	while (!step.done) step = walk.next(answerSync(step.value));
	return step.value;
}

export async function runAsync<T>(walk: Walk<T>): Promise<T> {
	let step = walk.next();
	while (!step.done) step = walk.next(await answerAsync(step.value));
	return step.value;
}
