import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";
import { lockSyncOwnerChecked } from "./file-lock.ts";
import { resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { linkedWorktreeMainCheckoutDir } from "./linked-worktree-checkout.ts";
import { fsErrorCode } from "./tools/fs-error-code.ts";
import { projectTrustKey, recordTrustStoreWrites } from "./trust-store-write-log.ts";
import { holdTrustStoreLockInRealm, inTrustStoreWriteTurn, trustStoreLockHeldInRealm } from "./trust-store-writers.ts";

export { hasTrustRequiringProjectResources, projectAgentsSkillDirs } from "./trust-requiring-resources.ts";

export type ProjectTrustDecision = boolean | null;

export interface ProjectTrustStoreEntry {
	path: string;
	decision: boolean;
}

/** The nearest entry at or above a folder; `decision: null` is an explicit "no decision, none inherited" entry. */
export interface ProjectTrustNearestEntry {
	path: string;
	decision: ProjectTrustDecision;
}

export interface ProjectTrustUpdate {
	path: string;
	/** `null` removes the folder's entry; `"no_inherit"` saves an explicit `null` for it (see `findNearestTrustEntry`). */
	decision: ProjectTrustDecision | "no_inherit";
}

export interface ProjectTrustOption {
	label: string;
	trusted: boolean;
	updates: ProjectTrustUpdate[];
	savedPath?: string;
}

type TrustFile = Record<string, boolean | null | undefined>;

/**
 * The nearest entry at or above `cwd`. An explicit `null` saved for a folder (`set_project_trust`'s `no_inherit`) is an
 * entry as well: it holds no decision, and the walk stops there, so neither a folder above it nor, for a linked
 * worktree, the main checkout decides for it. Readers older than that skip a `null` and keep walking: they inherit as
 * before, and never fail on it.
 */
function findNearestTrustEntry(data: TrustFile, cwd: string): ProjectTrustNearestEntry | null {
	return nearestTrustEntryAt(data, projectTrustKey(cwd));
}

/** `findNearestTrustEntry` from a folder already keyed as the store keys it (`projectTrustKey`). */
function nearestTrustEntryAt(data: TrustFile, key: string): ProjectTrustNearestEntry | null {
	let currentDir = key;
	while (true) {
		const value = data[currentDir];
		if (value === true || value === false || value === null) {
			return { path: currentDir, decision: value };
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return null;
		}
		currentDir = parentDir;
	}
}

export function getProjectTrustParentPath(cwd: string): string | undefined {
	const trustPath = projectTrustKey(cwd);
	const parentDir = dirname(trustPath);
	return parentDir === trustPath ? undefined : parentDir;
}

export function getProjectTrustOptions(cwd: string, options?: { includeSessionOnly?: boolean }): ProjectTrustOption[] {
	const trustPath = projectTrustKey(cwd);
	const trustOptions: ProjectTrustOption[] = [
		{ label: "Trust", trusted: true, updates: [{ path: trustPath, decision: true }], savedPath: trustPath },
	];
	const parentPath = getProjectTrustParentPath(cwd);
	if (parentPath !== undefined) {
		trustOptions.push({
			label: `Trust parent folder (${parentPath})`,
			trusted: true,
			updates: [
				{ path: parentPath, decision: true },
				{ path: trustPath, decision: null },
			],
			savedPath: parentPath,
		});
	}
	if (options?.includeSessionOnly) {
		trustOptions.push({ label: "Trust (this session only)", trusted: true, updates: [] });
	}
	trustOptions.push({
		label: "Do not trust",
		trusted: false,
		updates: [{ path: trustPath, decision: false }],
		savedPath: trustPath,
	});
	if (options?.includeSessionOnly) {
		trustOptions.push({ label: "Do not trust (this session only)", trusted: false, updates: [] });
	}
	return trustOptions;
}

/**
 * `set_project_trust`'s `no_inherit`: no decision for the folder, and none inherited from a folder above it or, for a
 * linked worktree, from its main checkout, so the folder is decided as if nothing were saved (Full access trusts it,
 * a session that may ask asks). `/trust` never offers it.
 */
export function getProjectTrustNoInheritOption(cwd: string): ProjectTrustOption {
	const trustPath = projectTrustKey(cwd);
	return {
		label: "No decision, and none inherited",
		trusted: false,
		updates: [{ path: trustPath, decision: "no_inherit" }],
		savedPath: trustPath,
	};
}

function readTrustFile(path: string): TrustFile {
	if (!existsSync(path)) {
		return {};
	}
	return parseTrustFile(path, readFileSync(path, "utf-8"));
}

function parseTrustFile(path: string, text: string): TrustFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(text));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to read trust store ${path}: ${message}`);
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`Invalid trust store ${path}: expected an object`);
	}

	const data: TrustFile = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (value !== true && value !== false && value !== null) {
			throw new Error(`Invalid trust store ${path}: value for ${JSON.stringify(key)} must be true, false, or null`);
		}
		data[key] = value;
	}
	return data;
}

function writeTrustFile(path: string, data: TrustFile): void {
	const sorted: TrustFile = {};
	for (const key of Object.keys(data).sort()) {
		const value = data[key];
		if (value === true || value === false || value === null) {
			sorted[key] = value;
		}
	}
	// 0700 whatever the umask: this can be the first write under a fresh agent dir, which the RPC host takes as its key
	// root (senpi#6560). The mode alone suffices (umask only clears bits); no chmod, the RPC session path's sync
	// baseline is frozen (no-sync-in-session-path.baseline.json).
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`, "utf-8");
}

function acquireTrustLockSync(path: string): () => void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	return lockTrustDirSync(path);
}

/**
 * The store lock, taken without creating the agent directory: `undefined` when that directory does not exist, so the
 * store was never written and holds no decision (senpi#8324). Reading creates nothing, with no extra probe of the store.
 */
function acquireTrustReadLockSync(path: string): (() => void) | undefined {
	try {
		return lockTrustDirSync(path);
	} catch (error) {
		if (fsErrorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function lockTrustDirSync(path: string): () => void {
	const trustDir = dirname(path);
	const maxAttempts = 10;
	const delayMs = 20;
	let lastError: unknown;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return lockSyncOwnerChecked(trustDir, { realpath: false, lockfilePath: `${path}.lock` });
		} catch (error) {
			const code =
				typeof error === "object" && error !== null && "code" in error
					? String((error as { code?: unknown }).code)
					: undefined;
			if (code !== "ELOCKED" || attempt === maxAttempts) {
				throw error;
			}
			lastError = error;
			const start = Date.now();
			while (Date.now() - start < delayMs) {
				// Sleep synchronously to avoid changing trust store callers to async.
			}
		}
	}

	if (lastError instanceof Error) {
		throw lastError;
	}
	throw new Error("Failed to acquire trust store lock");
}

function absentAsUndefined(error: unknown): undefined {
	if (fsErrorCode(error) === "ENOENT") return undefined;
	throw error;
}

/** Runs `read` under the store lock; `absent` when the agent directory does not exist (nothing was ever saved). */
function withTrustFileReadLock<T>(path: string, read: () => T, absent: T): T {
	if (trustStoreLockHeldInRealm(path)) return read();
	const release = acquireTrustReadLockSync(path);
	if (release === undefined) return absent;
	try {
		return read();
	} finally {
		release();
	}
}

/**
 * Runs `write` holding the store lock across its awaits, after every earlier write of this realm. The lock is taken
 * and recorded as this realm's in one synchronous step, so a synchronous reader of the realm never meets it unrecorded.
 */
function withTrustFileWriteLock(path: string, write: () => Promise<void>): Promise<void> {
	return inTrustStoreWriteTurn(path, async () => {
		const release = acquireTrustLockSync(path);
		const releaseHold = holdTrustStoreLockInRealm(path);
		try {
			await write();
		} finally {
			releaseHold();
			release();
		}
	});
}

export class ProjectTrustStore {
	private trustPath: string;
	/** Counts the writes made through `setMany`, by any process; bumped under the store lock. */
	private generationPath: string;

	constructor(agentDir: string) {
		this.trustPath = join(resolvePath(agentDir), "trust.json");
		this.generationPath = `${this.trustPath}.generation`;
	}

	/**
	 * Changes on every write made through `setMany` by an engine that has this generation file, in any process or
	 * engine copy: each such write bumps it under the store lock before it writes `trust.json`, so a value read
	 * before the write never equals one read after it. Any other writer (an older engine sharing the agent
	 * directory, another program editing `trust.json`) changes it only when it changes the file's modification
	 * time or size.
	 */
	async revision(): Promise<string> {
		const stats = await stat(this.trustPath, { bigint: true }).catch(absentAsUndefined);
		return `${await this.readGeneration()}:${stats === undefined ? "absent" : `${stats.mtimeNs}:${stats.size}`}`;
	}

	private async readGeneration(): Promise<number> {
		const text = await readFile(this.generationPath, "utf-8").catch(absentAsUndefined);
		if (text === undefined) return 0;
		const generation = Number.parseInt(text, 10);
		return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
	}

	/**
	 * The nearest entry at or above `key` (a `projectTrustKey`) with the revision it was read at, read without blocking
	 * and without the store lock, which a synchronous reader or writer of this process may be spinning on: a read is kept
	 * only when the revision did not move across it and the file parses, so a write in progress (by any process) is read
	 * again, never half done. Rejects when the store stays unreadable. `entry` is `null` when nothing is saved.
	 */
	async readNearestEntry(
		key: string,
	): Promise<{ readonly revision: string; readonly entry: ProjectTrustNearestEntry | null }> {
		const maxAttempts = 10;
		for (let attempt = 1; ; attempt++) {
			const before = await this.revision();
			const text = await readFile(this.trustPath, "utf-8").catch(absentAsUndefined);
			const revision = await this.revision();
			let failure: unknown = new Error(`Trust store ${this.trustPath} kept changing while it was read`);
			if (revision === before) {
				try {
					return {
						revision,
						entry: text === undefined ? null : nearestTrustEntryAt(parseTrustFile(this.trustPath, text), key),
					};
				} catch (error) {
					failure = error;
				}
			}
			if (attempt === maxAttempts) throw failure;
			await delay(20);
		}
	}

	get(cwd: string): ProjectTrustDecision {
		return this.getNearestEntry(cwd)?.decision ?? null;
	}

	/** The nearest saved decision at or above `cwd`; `null` also when the nearest entry holds no decision. */
	getEntry(cwd: string): ProjectTrustStoreEntry | null {
		const entry = this.getNearestEntry(cwd);
		return entry === null || entry.decision === null ? null : { path: entry.path, decision: entry.decision };
	}

	getNearestEntry(cwd: string): ProjectTrustNearestEntry | null {
		// A store never written holds no decision; reading it creates nothing (senpi#8324).
		return withTrustFileReadLock(
			this.trustPath,
			() => findNearestTrustEntry(readTrustFile(this.trustPath), cwd),
			null,
		);
	}

	async set(cwd: string, decision: ProjectTrustDecision): Promise<void> {
		await this.setMany([{ path: cwd, decision }]);
	}

	async setMany(decisions: ProjectTrustUpdate[]): Promise<void> {
		await withTrustFileWriteLock(this.trustPath, async () => {
			const data = readTrustFile(this.trustPath);
			for (const { path, decision } of decisions) {
				const key = projectTrustKey(path);
				if (decision === null) {
					delete data[key];
				} else {
					data[key] = decision === "no_inherit" ? null : decision;
				}
			}
			// Bumped first and replaced whole: a failed bump saves nothing, and a reader never sees a half-written count.
			const nextGeneration = `${this.generationPath}.next`;
			await writeFile(nextGeneration, `${(await this.readGeneration()) + 1}\n`, "utf-8");
			await rename(nextGeneration, this.generationPath);
			writeTrustFile(this.trustPath, data);
			recordTrustStoreWrites(decisions.map(({ path, decision }) => ({ key: projectTrustKey(path), decision })));
		});
	}
}

/**
 * What is saved for a folder: a decision, `"no_inherit"` for the explicit no-decision entry
 * (`set_project_trust`'s `no_inherit`), or `null` when nothing is saved. The two undecided values stay
 * apart because only `null` may be filled in by an answer the process kept without saving it.
 */
export type SavedProjectTrust = boolean | "no_inherit" | null;

/**
 * What is saved for `cwd`: the store's own entry (the folder or the nearest folder above it), and only
 * when it has none and `cwd` is inside a linked git worktree, the main checkout's entry for the
 * matching folder. An entry saved for the worktree or above it always wins, including the explicit
 * no-decision entry, which leaves the folder undecided.
 */
export async function getSavedProjectTrustState(store: ProjectTrustStore, cwd: string): Promise<SavedProjectTrust> {
	const own = store.getNearestEntry(cwd);
	if (own !== null) return own.decision ?? "no_inherit";
	const mainCheckoutDir = await linkedWorktreeMainCheckoutDir(cwd);
	if (mainCheckoutDir === undefined) return null;
	const main = store.getNearestEntry(mainCheckoutDir);
	return main === null ? null : (main.decision ?? "no_inherit");
}

/** The saved decision for `cwd` (`getSavedProjectTrustState`), with both undecided values as `null`. */
export async function getSavedProjectTrust(store: ProjectTrustStore, cwd: string): Promise<ProjectTrustDecision> {
	const saved = await getSavedProjectTrustState(store, cwd);
	return saved === "no_inherit" ? null : saved;
}
