import { type ExtensionToolContext, resolveToCwd } from "@code-yeongyu/senpi";
import type { TimeoutPauseHandle } from "../timeouts/idle-timeout.ts";
import { createDiskCwdVerdictCache, type CwdVerdictCache, nearestGitRoot } from "./cwd-verdict-cache.ts";
import type { CellWrittenFilesOutcome } from "./report.ts";
import type { FsAccess, RunGit, ScheduleTimeout } from "./scan-boundaries.ts";
import { WrittenFilesTracker } from "./tracker.ts";
import type { OpenWindowOptions, ToolCallHold } from "./window.ts";
import { type ScanFs, workspaceFs } from "./workspace-fs.ts";
import { WorkspaceScanner } from "./workspace-scan.ts";
import { reportWrittenFiles, selectWrittenFiles } from "./write-hooks.ts";

export interface CellWrittenFiles {
	readonly ready: Promise<void>;
	recordWrite(absolutePath: string): void;
	settle(signal: AbortSignal): Promise<CellWrittenFilesOutcome | undefined>;
	close(): void;
}

export async function settleWrittenFiles(
	written: CellWrittenFiles | undefined,
	signal: AbortSignal,
	budgets: readonly TimeoutPauseHandle[],
): Promise<CellWrittenFilesOutcome | undefined> {
	if (written === undefined) return undefined;
	for (const budget of budgets) budget.pause();
	try {
		return await written.settle(signal);
	} finally {
		for (const budget of budgets) budget.resume();
	}
}

export interface WrittenFilesOptions {
	readonly cwd: string;
	readonly artifactsDir: string;
	readonly git: RunGit;
	readonly fs: FsAccess;
	readonly timeoutMs?: number;
	readonly pathLimit?: number;
	readonly now?: () => number;
	readonly scheduleTimeout?: ScheduleTimeout;
	readonly cwdCachePath?: string;
	readonly cwdCache?: CwdVerdictCache;
	readonly hooksRunHere?: () => boolean;
}

export function isHookedWriteTool(toolName: string): boolean {
	return toolName === "write" || toolName === "edit";
}

export class WrittenFiles {
	readonly #cwd: string;
	readonly #fs: ScanFs;
	readonly #hooksRunHere: () => boolean;
	readonly #tracker: WrittenFilesTracker;

	constructor(options: WrittenFilesOptions) {
		this.#cwd = options.cwd;
		const fs = workspaceFs(options, options.fs);
		this.#fs = fs;
		this.#hooksRunHere = options.hooksRunHere ?? (() => true);
		const cwdCache =
			options.cwdCache ??
			(options.cwdCachePath === undefined
				? undefined
				: createDiskCwdVerdictCache(options.cwdCachePath, {
						...(options.now === undefined ? {} : { now: options.now }),
					}));
		const scanner = new WorkspaceScanner({
			cwd: options.cwd,
			artifactsDir: options.artifactsDir,
			git: options.git,
			fs,
			...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
			...(options.pathLimit === undefined ? {} : { pathLimit: options.pathLimit }),
			...(options.now === undefined ? {} : { now: options.now }),
			...(options.scheduleTimeout === undefined ? {} : { scheduleTimeout: options.scheduleTimeout }),
			...(cwdCache === undefined ? {} : { cwdCache }),
		});
		this.#tracker = new WrittenFilesTracker({
			cwd: options.cwd,
			scan: (previous) => scanner.scan(previous),
			stat: (path) => fs.stat(path),
			realpath: (path) => options.fs.realpath(path),
			...(cwdCache === undefined ? {} : { cwdCache }),
			nearestGitRoot: () => nearestGitRoot(options.cwd),
		});
	}

	open(ctx: ExtensionToolContext, options?: OpenWindowOptions): CellWrittenFiles {
		const window = this.#tracker.open(options);
		const report =
			this.#hooksRunHere() && typeof ctx.reportToolResult === "function"
				? (reported: Parameters<ExtensionToolContext["reportToolResult"]>[0]) => ctx.reportToolResult(reported)
				: undefined;
		return {
			ready: window.ready,
			recordWrite: (absolutePath) => window.recordWrite(absolutePath),
			settle: async (signal) => {
				try {
					const change = await window.settle((files) => selectWrittenFiles(files, this.#fs, report !== undefined));
					if (change.kind === "off") return undefined;
					if (change.kind === "unchecked") return change;
					const written = await reportWrittenFiles(change.selection, {
						fs: this.#fs,
						report,
						noteHooked: (path) => window.hooked(path),
						start: (path) => window.start(path),
						skipped: (path) => window.skipped(path),
						failed: (path) => window.failed(path),
						signal,
					});
					if (written === undefined) return undefined;
					return { kind: "written", report: written, hooksAvailable: report !== undefined };
				} catch (error) {
					return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
				} finally {
					window.release();
				}
			},
			close: () => window.close(),
		};
	}

	async noteToolCall(toolName: string, params: unknown): Promise<void> {
		const path = calledPath(toolName, params, this.#cwd);
		if (path !== undefined) await this.#tracker.noteHooked(path);
	}

	async startToolCall(toolName: string, params: unknown): Promise<ToolCallHold | undefined> {
		const path = calledPath(toolName, params, this.#cwd);
		return path === undefined ? undefined : await this.#tracker.holdForCall(path);
	}
}

function calledPath(toolName: string, params: unknown, cwd: string): string | undefined {
	if (!isHookedWriteTool(toolName) || typeof params !== "object" || params === null) return undefined;
	const path = "path" in params ? params.path : undefined;
	if (typeof path !== "string" || path === "") return undefined;
	try {
		return resolveToCwd(path, cwd);
	} catch {
		return undefined;
	}
}
