import { isAbsolute, join, relative, sep } from "node:path";
import { type CwdVerdictCache, nearestGitRoot } from "./cwd-verdict-cache.ts";
import { parseNameStatus, parseStatus } from "./git-status-parse.ts";
import {
	defaultScheduleTimeout,
	type FileSignature,
	type GitOutcome,
	type RunGit,
	type ScheduleTimeout,
} from "./scan-boundaries.ts";
import { excludedDirectories, isSourcePath, SOURCE_FILE_MAX_BYTES } from "./source-file.ts";
import type { ScanFs } from "./workspace-fs.ts";

const SCAN_TIMEOUT_MS = 500;
const SCAN_PATH_LIMIT = 5_000;
const STAT_BATCH = 64;
const INITIAL_HEAD = "(initial)";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type ScanSkipReason = "git_unavailable" | "over_budget" | "scan_failed";

export interface ScannedFiles {
	readonly files: ReadonlyMap<string, FileSignature>;
	readonly head: string | undefined;
	readonly tracked: ReadonlySet<string>;
}

export type WorkspaceScan =
	| ({ readonly kind: "files" } & ScannedFiles)
	| { readonly kind: "skipped"; readonly reason: ScanSkipReason; readonly permanent?: boolean };

type ScanMode = { readonly kind: "repository"; readonly prefix: string } | { readonly kind: "plain" };

export interface WorkspaceScannerOptions {
	readonly cwd: string;
	readonly artifactsDir: string;
	readonly git: RunGit;
	readonly fs: ScanFs;
	readonly timeoutMs?: number;
	readonly pathLimit?: number;
	readonly now?: () => number;
	readonly scheduleTimeout?: ScheduleTimeout;
	readonly cwdCache?: CwdVerdictCache;
	readonly nearestGitRoot?: () => string | null;
}

type StatBatchOutcome =
	| { readonly kind: "ok"; readonly signatures: readonly (FileSignature | undefined)[] }
	| { readonly kind: "timeout" };

export class WorkspaceScanner {
	readonly #cwd: string;
	readonly #scratchDir: string;
	readonly #artifactsPrefix: string | undefined;
	readonly #runGit: RunGit;
	readonly #fs: ScanFs;
	readonly #timeoutMs: number;
	readonly #pathLimit: number;
	readonly #now: () => number;
	readonly #scheduleTimeout: ScheduleTimeout;
	readonly #cwdCache: CwdVerdictCache | undefined;
	readonly #nearestGitRoot: () => string | null;
	#mode: ScanMode | undefined;
	#scratchReady = false;

	constructor(options: WorkspaceScannerOptions) {
		this.#cwd = options.cwd;
		this.#scratchDir = join(options.artifactsDir, "written-files-scan");
		const inside = relative(options.cwd, options.artifactsDir);
		this.#artifactsPrefix =
			inside === "" || inside.startsWith("..") || isAbsolute(inside) ? undefined : `${inside.split(sep).join("/")}/`;
		this.#runGit = options.git;
		this.#fs = options.fs;
		this.#timeoutMs = options.timeoutMs ?? SCAN_TIMEOUT_MS;
		this.#pathLimit = options.pathLimit ?? SCAN_PATH_LIMIT;
		this.#now = options.now ?? Date.now;
		this.#scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
		this.#cwdCache = options.cwdCache;
		this.#nearestGitRoot = options.nearestGitRoot ?? (() => nearestGitRoot(options.cwd));
	}

	async scan(previous?: ScannedFiles): Promise<WorkspaceScan> {
		const deadlineMs = this.#now() + this.#timeoutMs;
		if (this.#mode === undefined) {
			const cached = this.#cwdCache?.get(this.#cwd);
			if (cached?.kind === "over_budget") return { kind: "skipped", reason: "over_budget", permanent: true };
			if (cached?.kind === "plain") this.#mode = { kind: "plain" };
			else if (cached?.kind === "repository") this.#mode = { kind: "repository", prefix: cached.prefix };
		}
		const mode = this.#mode ?? (await this.#detectMode(deadlineMs));
		if (typeof mode === "string") return { kind: "skipped", reason: mode };
		this.#mode = mode;
		return mode.kind === "repository"
			? this.#scanRepository(mode.prefix, previous, deadlineMs)
			: this.#scanPlain(deadlineMs);
	}

	async #detectMode(deadlineMs: number): Promise<ScanMode | ScanSkipReason> {
		const gitRoot = this.#nearestGitRoot();
		const located = await this.#git(["rev-parse", "--show-toplevel", "--show-prefix"], deadlineMs);
		if (located.kind === "unavailable" || located.kind === "over_budget") return skipReason(located);
		if (located.kind === "exit") {
			this.#cwdCache?.set(this.#cwd, { kind: "plain", gitRoot });
			return { kind: "plain" };
		}
		const prefix = located.stdout.split("\n")[1] ?? "";
		if (prefix === "") {
			this.#cwdCache?.set(this.#cwd, { kind: "repository", prefix, gitRoot });
			return { kind: "repository", prefix };
		}
		const ignored = await this.#git(["check-ignore", "--quiet", "."], deadlineMs);
		if (ignored.kind === "over_budget") return "over_budget";
		const resolved: ScanMode = ignored.kind === "ok" ? { kind: "plain" } : { kind: "repository", prefix };
		this.#cwdCache?.set(
			this.#cwd,
			resolved.kind === "plain"
				? { kind: "plain", gitRoot }
				: { kind: "repository", prefix: resolved.prefix, gitRoot },
		);
		return resolved;
	}

	async #scanRepository(
		prefix: string,
		previous: ScannedFiles | undefined,
		deadlineMs: number,
	): Promise<WorkspaceScan> {
		const status = await this.#git(
			[
				"status",
				"--porcelain=v2",
				"--branch",
				"-z",
				"--untracked-files=all",
				"--no-renames",
				"--ignore-submodules=all",
				"--",
				".",
			],
			deadlineMs,
		);
		if (status.kind !== "ok") return { kind: "skipped", reason: skipReason(status) };
		const { head, untracked, tracked, untrackedFromIndex } = parseStatus(status.stdout);
		const committed: string[] = [];
		const previousHead = previous?.head;
		if (previousHead !== undefined && head !== undefined && head !== previousHead && head !== INITIAL_HEAD) {
			const since = previousHead === INITIAL_HEAD ? EMPTY_TREE : previousHead;
			const diff = await this.#git(
				["diff", "--name-status", "-z", "--no-renames", since, head, "--", "."],
				deadlineMs,
			);
			if (diff.kind === "over_budget") return { kind: "skipped", reason: "over_budget" };
			if (diff.kind === "ok") {
				const { added, deleted } = parseNameStatus(diff.stdout);
				committed.push(...added);
				untrackedFromIndex.push(...deleted);
			}
		}
		const inWorkspace = (paths: readonly string[]) =>
			paths.flatMap((path) => (path.startsWith(prefix) ? [path.slice(prefix.length)] : []));
		const gone = new Set(inWorkspace(untrackedFromIndex));
		const listed = new Set(inWorkspace(tracked));
		const unlisted = [...new Set([...inWorkspace(committed), ...(previous?.tracked ?? [])])].filter(
			(path) => !gone.has(path) && !listed.has(path),
		);
		const indexed = await this.#indexed(unlisted, deadlineMs);
		if (indexed === "over_budget") return { kind: "skipped", reason: "over_budget" };
		const trackedHere = [...listed, ...unlisted.filter((path) => indexed.has(path))];
		return this.#signatures([...inWorkspace(untracked), ...trackedHere], head, new Set(trackedHere), deadlineMs);
	}

	async #indexed(paths: readonly string[], deadlineMs: number): Promise<ReadonlySet<string> | "over_budget"> {
		if (paths.length === 0) return new Set();
		if (paths.length > this.#pathLimit) return "over_budget";
		const listed = await this.#git(["--literal-pathspecs", "ls-files", "-z", "--cached", "--", ...paths], deadlineMs);
		if (listed.kind === "over_budget") return "over_budget";
		return new Set(listed.kind === "ok" ? listed.stdout.split("\0").filter((path) => path !== "") : []);
	}

	async #scanPlain(deadlineMs: number): Promise<WorkspaceScan> {
		if (!this.#scratchReady) {
			const created = await this.#git(["init", "--quiet", this.#scratchDir], deadlineMs);
			if (created.kind !== "ok") return plainSkip(created);
			this.#scratchReady = true;
		}
		const listed = await this.#git(
			[
				`--git-dir=${join(this.#scratchDir, ".git")}`,
				`--work-tree=${this.#cwd}`,
				"ls-files",
				"-z",
				"--others",
				"--exclude-standard",
				...excludedDirectories().map((directory) => `--exclude=${directory}/`),
			],
			deadlineMs,
		);
		if (listed.kind !== "ok") return plainSkip(listed);
		const result = await this.#signatures(listed.stdout.split("\0"), undefined, new Set(), deadlineMs);
		if (result.kind === "skipped" && result.reason === "over_budget") {
			return { kind: "skipped", reason: "over_budget", permanent: true };
		}
		return result;
	}

	async #signatures(
		paths: readonly string[],
		head: string | undefined,
		tracked: ReadonlySet<string>,
		deadlineMs: number,
	): Promise<WorkspaceScan> {
		const artifacts = this.#artifactsPrefix;
		const candidates = [...new Set(paths)].filter(
			(path) => isSourcePath(path) && (artifacts === undefined || !path.startsWith(artifacts)),
		);
		if (candidates.length > this.#pathLimit) return { kind: "skipped", reason: "over_budget" };
		const files = new Map<string, FileSignature>();
		for (let start = 0; start < candidates.length; start += STAT_BATCH) {
			const left = deadlineMs - this.#now();
			if (left <= 0) return { kind: "skipped", reason: "over_budget" };
			const batch = candidates.slice(start, start + STAT_BATCH);
			const batchResult = await this.#statBatch(batch, left);
			if (batchResult.kind === "timeout") return { kind: "skipped", reason: "over_budget" };
			batch.forEach((path, index) => {
				const signature = batchResult.signatures[index];
				if (signature !== undefined && signature.size <= SOURCE_FILE_MAX_BYTES) files.set(path, signature);
			});
		}
		return { kind: "files", files, head, tracked: new Set([...tracked].filter((path) => files.has(path))) };
	}

	async #statBatch(batch: readonly string[], timeoutMs: number): Promise<StatBatchOutcome> {
		let cancel: (() => void) | undefined;
		const timer = new Promise<StatBatchOutcome>((resolve) => {
			cancel = this.#scheduleTimeout(timeoutMs, () => resolve({ kind: "timeout" }));
		});
		try {
			return await Promise.race([
				Promise.all(batch.map((path) => this.#fs.stat(join(this.#cwd, path)))).then(
					(signatures): StatBatchOutcome => ({ kind: "ok", signatures }),
				),
				timer,
			]);
		} finally {
			cancel?.();
		}
	}

	#git(args: readonly string[], deadlineMs: number): Promise<GitOutcome> {
		const left = deadlineMs - this.#now();
		if (left <= 0) return Promise.resolve({ kind: "over_budget" });
		return this.#runGit(args, { cwd: this.#cwd, timeoutMs: left });
	}
}

function skipReason(outcome: Exclude<GitOutcome, { kind: "ok" }>): ScanSkipReason {
	if (outcome.kind === "unavailable") return "git_unavailable";
	return outcome.kind === "over_budget" ? "over_budget" : "scan_failed";
}

function plainSkip(outcome: Exclude<GitOutcome, { kind: "ok" }>): WorkspaceScan {
	const reason = skipReason(outcome);
	return reason === "over_budget" ? { kind: "skipped", reason, permanent: true } : { kind: "skipped", reason };
}
