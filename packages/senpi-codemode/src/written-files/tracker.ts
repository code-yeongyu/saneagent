import { relative, sep } from "node:path";
import type { CwdVerdictCache } from "./cwd-verdict-cache.ts";
import { createModelCallHold } from "./model-call-hold.ts";
import { type Claim, FileOwnership, type Owner } from "./ownership.ts";
import { type RecordedWritesContext, settleRecordedWrites } from "./recorded-writes.ts";
import { type FileSignature, type FsAccess, sameSignature } from "./scan-boundaries.ts";
import { diffAndClaimScan, setEntry } from "./tracker-diff.ts";
import {
	type ChangedFile,
	type ClaimRelease,
	type OpenWindowOptions,
	type ToolCallHold,
	type WrittenFilesChange,
	type WrittenFilesSelection,
	type WrittenFilesWindow,
} from "./window.ts";
import { escapesWorkspace, type ScanFs } from "./workspace-fs.ts";
import type { ScanSkipReason, ScannedFiles, WorkspaceScan } from "./workspace-scan.ts";

export interface WrittenFilesTrackerOptions {
	readonly cwd: string;
	readonly scan: (previous?: ScannedFiles) => Promise<WorkspaceScan>;
	readonly stat: ScanFs["stat"];
	readonly realpath: FsAccess["realpath"];
	readonly cwdCache?: CwdVerdictCache;
	readonly nearestGitRoot?: () => string | null;
}

const SKIPS_BEFORE_OFF = 3;

export class WrittenFilesTracker {
	readonly #cwd: string;
	readonly #scan: WrittenFilesTrackerOptions["scan"];
	readonly #stat: ScanFs["stat"];
	readonly #realpath: FsAccess["realpath"];
	readonly #cwdCache: CwdVerdictCache | undefined;
	readonly #nearestGitRoot: () => string | null;
	readonly #hooked = new Map<string, FileSignature>();
	readonly #ownership = new FileOwnership();
	#queue: Promise<void> = Promise.resolve();
	#baseline: ScannedFiles | undefined;
	#skipped: ScanSkipReason | undefined;
	#skips = 0;
	#live = 0;
	#activeCells = 0;
	#disabled = false;

	constructor(options: WrittenFilesTrackerOptions) {
		this.#cwd = options.cwd;
		this.#scan = options.scan;
		this.#stat = options.stat;
		this.#realpath = options.realpath;
		this.#cwdCache = options.cwdCache;
		this.#nearestGitRoot = options.nearestGitRoot ?? (() => null);
		if (options.cwdCache?.get(options.cwd)?.kind === "over_budget") {
			this.#disabled = true;
			this.#skipped = "over_budget";
		}
	}

	open(options: OpenWindowOptions = {}): WrittenFilesWindow {
		const scans = !this.#disabled && options.mayWrite !== false;
		this.#activeCells += 1;
		if (scans) this.#live += 1;
		const ready = !scans
			? Promise.resolve()
			: this.#live === 1
				? this.#enqueue(() => this.#recordBaseline())
				: this.#queue;
		const owner: Owner = { closed: false };
		const recorded = new Set<string>();
		const claimOf = (absolutePath: string) => {
			const path = this.#workspacePath(absolutePath);
			const claim = path === undefined ? undefined : this.#ownership.claimOf(path, owner);
			return claim === undefined || path === undefined ? undefined : { path, claim };
		};
		const release = (keepStarted: boolean) => {
			for (const [path, claim] of this.#ownership.claimsOf(owner))
				if (!(keepStarted && claim.started)) this.#endClaim(path, claim, false);
		};
		const releaseFile = (absolutePath: string, reported: boolean): ClaimRelease => {
			const owned = claimOf(absolutePath);
			if (owned === undefined) return "released";
			const ceded = owned.claim.contested;
			this.#endClaim(owned.path, owned.claim, reported && !ceded);
			return ceded ? "ceded" : "released";
		};
		return {
			ready,
			recordWrite: (absolutePath) => {
				if (!owner.closed) recorded.add(absolutePath);
			},
			settle: (select) =>
				scans
					? this.#enqueue(() => this.#withHoldWatch((taken) => this.#compare(owner, select, taken, recorded)))
					: recorded.size === 0
						? Promise.resolve(
								this.#disabled
									? { kind: "off" }
									: { kind: "changed", selection: { listed: [], total: 0, hooks: false } },
							)
						: this.#enqueue(() =>
								this.#withHoldWatch((taken) =>
									settleRecordedWrites(this.#recordedContext(), owner, select, taken, recorded),
								),
							),
			start: (absolutePath) => {
				const owned = claimOf(absolutePath);
				if (owned === undefined || owner.closed) return "refused";
				if (owned.claim.contested) {
					this.#endClaim(owned.path, owned.claim, false);
					return "ceded";
				}
				owned.claim.started = true;
				return "started";
			},
			hooked: async (absolutePath) => {
				const claim = claimOf(absolutePath)?.claim;
				try {
					await this.#record(absolutePath, () => claim?.contested !== true);
				} finally {
					releaseFile(absolutePath, true);
				}
			},
			skipped: (absolutePath) => releaseFile(absolutePath, false),
			failed: (absolutePath) => releaseFile(absolutePath, true),
			release: () => release(false),
			close: () => {
				if (owner.closed) return;
				owner.closed = true;
				release(true);
				this.#activeCells -= 1;
				if (scans) this.#live -= 1;
				if (this.#live === 0) {
					this.#baseline = undefined;
					this.#skipped = undefined;
				}
				if (this.#activeCells === 0) this.#hooked.clear();
			},
		};
	}

	async noteHooked(absolutePath: string): Promise<void> {
		await this.#record(absolutePath, () => true);
	}

	async #record(absolutePath: string, still: () => boolean): Promise<void> {
		if (this.#activeCells === 0) return;
		const path = this.#workspacePath(absolutePath);
		if (path === undefined) return;
		const signature = await this.#stat(absolutePath);
		if (signature !== undefined && this.#activeCells > 0 && still()) this.#hooked.set(path, signature);
	}

	async holdForCall(absolutePath: string): Promise<ToolCallHold | undefined> {
		return await createModelCallHold(
			{ ...this.#recordedContext(), realpath: this.#realpath, noteHooked: (path) => this.noteHooked(path) },
			absolutePath,
		);
	}

	#endClaim(path: string, claim: Claim, reported: boolean): void {
		this.#ownership.endClaim(path);
		if (reported || claim.started) return;
		void this.#enqueue(async () => {
			const baseline = this.#baseline;
			const now = baseline?.files.get(path);
			if (baseline === undefined || now === undefined || !sameSignature(now, claim.advanced)) return;
			const files = new Map(baseline.files);
			setEntry(files, path, claim.before);
			this.#baseline = { ...baseline, files };
		});
	}

	#workspacePath(absolutePath: string): string | undefined {
		const inside = relative(this.#cwd, absolutePath);
		return inside === "" || escapesWorkspace(inside) ? undefined : inside.split(sep).join("/");
	}

	#recordedContext(): RecordedWritesContext {
		return {
			cwd: this.#cwd,
			ownership: this.#ownership,
			hooked: this.#hooked,
			stat: this.#stat,
			workspacePath: (path) => this.#workspacePath(path),
		};
	}

	async #recordBaseline(): Promise<void> {
		const scan = await this.#safeScan(undefined);
		if (this.#live === 0) return;
		if (scan.kind === "skipped") {
			this.#baseline = undefined;
			this.#skip(scan.reason, scan.permanent === true);
			return;
		}
		this.#skips = 0;
		this.#skipped = undefined;
		this.#baseline = { files: new Map(scan.files), head: scan.head, tracked: scan.tracked };
	}

	async #withHoldWatch(run: (taken: ReadonlySet<string>) => Promise<WrittenFilesChange>): Promise<WrittenFilesChange> {
		const holds = this.#ownership.watchHolds();
		try {
			return await run(holds.taken);
		} finally {
			holds.stop();
		}
	}

	async #compare(
		owner: Owner,
		select: Select,
		taken: ReadonlySet<string>,
		recorded: ReadonlySet<string>,
	): Promise<WrittenFilesChange> {
		const baseline = this.#baseline;
		if (baseline === undefined) {
			const reason = this.#skipped ?? "scan_failed";
			if (!this.#disabled && this.#live > 1) await this.#recordBaseline();
			if (recorded.size > 0)
				return await settleRecordedWrites(this.#recordedContext(), owner, select, taken, recorded);
			return { kind: "unchecked", reason, disabled: this.#disabled };
		}
		const scan = await this.#safeScan(baseline);
		if (scan.kind === "skipped") {
			this.#baseline = undefined;
			this.#skip(scan.reason, scan.permanent === true);
			if (recorded.size > 0)
				return await settleRecordedWrites(this.#recordedContext(), owner, select, taken, recorded);
			return { kind: "unchecked", reason: scan.reason, disabled: this.#disabled };
		}
		this.#skips = 0;
		const settled = await diffAndClaimScan(this.#recordedContext(), baseline, scan, owner, select, taken);
		this.#baseline = settled.nextBaseline;
		return settled.change;
	}

	#skip(reason: ScanSkipReason, permanent = false): void {
		this.#skipped = reason;
		this.#skips += 1;
		if (reason !== "git_unavailable" && !permanent && this.#skips < SKIPS_BEFORE_OFF) return;
		this.#disabled = true;
		if (reason === "over_budget") {
			this.#cwdCache?.set(this.#cwd, { kind: "over_budget", gitRoot: this.#nearestGitRoot() });
		}
	}

	async #safeScan(previous: ScannedFiles | undefined): Promise<WorkspaceScan> {
		try {
			return await this.#scan(previous);
		} catch {
			return { kind: "skipped", reason: "scan_failed" };
		}
	}

	#enqueue<Result>(task: () => Promise<Result>): Promise<Result> {
		const run = this.#queue.then(task);
		this.#queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}
}

type Select = (changed: readonly ChangedFile[]) => Promise<WrittenFilesSelection>;
