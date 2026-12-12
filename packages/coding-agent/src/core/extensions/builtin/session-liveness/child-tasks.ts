import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "../../types.ts";

interface CachedRecord {
	readonly mtimeMs: number;
	readonly size: number;
	readonly countsFor: readonly string[];
}

/**
 * One task directory's records, shared by every session of the process that reads it (senpi#8168). Each session used
 * to list and parse every record in the directory on its own 4 s poll: a host holding 200 restored sessions over a
 * directory of 351 records parsed ~17,500 files a second and pegged a core while every session was idle. A record is
 * parsed again only when its size or mtime changed, and inside one {@link withSharedListing} batch (the process poll)
 * a directory is listed once for every session that reads it.
 */
class TaskDirectory {
	private readonly records = new Map<string, CachedRecord>();
	private counts = new Map<string, number>();
	private listedInBatch: object | undefined;
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	count(sessionId: string, debug: (message: string) => void): number {
		if (batch === undefined || this.listedInBatch !== batch) this.refresh(debug);
		this.listedInBatch = batch;
		return this.counts.get(sessionId) ?? 0;
	}

	private refresh(debug: (message: string) => void): void {
		let files: string[];
		try {
			files = readdirSync(this.path).filter((file) => file.endsWith(".json"));
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
				debug("Child-task directory unavailable");
			this.records.clear();
			this.counts = new Map();
			return;
		}
		const present = new Set(files);
		for (const file of this.records.keys()) if (!present.has(file)) this.records.delete(file);
		const counts = new Map<string, number>();
		for (const file of files) {
			for (const sessionId of this.read(file, debug)) counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1);
		}
		this.counts = counts;
	}

	private read(file: string, debug: (message: string) => void): readonly string[] {
		const path = join(this.path, file);
		try {
			const { mtimeMs, size } = statSync(path);
			const cached = this.records.get(file);
			if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === size) return cached.countsFor;
			const countsFor = activeOwners(JSON.parse(readFileSync(path, "utf8")));
			this.records.set(file, { mtimeMs, size, countsFor });
			return countsFor;
		} catch {
			// Task records are an external, concurrently-written boundary: nothing is cached, so the next refresh retries.
			this.records.delete(file);
			debug("Ignored an unreadable or partial child-task record");
			return [];
		}
	}
}

function activeOwners(record: unknown): readonly string[] {
	if (typeof record !== "object" || record === null || !("status" in record)) return [];
	if (record.status !== "running" && record.status !== "pending") return [];
	const owners = new Set<string>();
	if ("root_session_id" in record && typeof record.root_session_id === "string") owners.add(record.root_session_id);
	if ("parent_session_id" in record && typeof record.parent_session_id === "string")
		owners.add(record.parent_session_id);
	return [...owners];
}

const directories = new Map<string, TaskDirectory>();
let batch: object | undefined;

/** Runs `poll` with every directory listed at most once however many sessions read it, as one batch. */
export function withSharedListing(poll: () => void): void {
	const outer = batch;
	batch = {};
	try {
		poll();
	} finally {
		batch = outer;
	}
}

/** The session a child-task count is for: its work dir and its session manager, read once when the watcher binds. */
export type ChildTaskSource = Pick<ExtensionContext, "cwd" | "sessionManager">;

/** Child tasks of this session whose record on disk says they are pending or running. */
export function countRunningChildTasks(source: ChildTaskSource, debug: (message: string) => void): number {
	const path = join(source.cwd, ".omo", "senpi-task", "tasks");
	let directory = directories.get(path);
	if (directory === undefined) {
		directory = new TaskDirectory(path);
		directories.set(path, directory);
	}
	return directory.count(source.sessionManager.getSessionId(), debug);
}
