import { resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import type { FilesystemPolicyChecker, ToolDefinition } from "../../extensions/types.ts";
import { defaultToolMachine, type ToolMachine } from "../machine.ts";
import { grepRenderers } from "../renderers/grep.ts";
import { wrapToolDefinition } from "../tool-definition-wrapper.ts";
import { GREP_MAX_LINE_LENGTH, type TruncationResult } from "../truncate.ts";
import { admitContent } from "./admit.ts";
import type { GrepEngineMatch, GrepEngineRequest, GrepEngineResult } from "./engine.ts";
import { formatGrepContent } from "./format.ts";
import { searchPattern } from "./pattern.ts";
import { pathOrder } from "./rg/paths.ts";
import { resolveGrepRoots } from "./roots.ts";
import { createRgEngine } from "./rg-engine.ts";
import { resolveGrepEngine } from "./select-engine.ts";

const strings = () => Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())]));
const grepSchema = Type.Object({
	pattern: Type.String(),
	path: strings(),
	glob: strings(),
	type: Type.Optional(Type.String()),
	ignoreCase: Type.Optional(Type.Boolean()),
	literal: Type.Optional(Type.Boolean()),
	multiline: Type.Optional(Type.Boolean()),
	context: Type.Optional(Type.Number()),
	before: Type.Optional(Type.Number()),
	after: Type.Optional(Type.Number()),
	mode: Type.Optional(Type.Union([Type.Literal("content"), Type.Literal("count"), Type.Literal("files")])),
	limit: Type.Optional(Type.Number()),
	skip: Type.Optional(Type.Number()),
	timeoutMs: Type.Optional(Type.Number()),
	resume: Type.Optional(Type.String()),
	hidden: Type.Optional(Type.Boolean()),
	gitignore: Type.Optional(Type.Boolean()),
});
export type GrepToolInput = Static<typeof grepSchema>;
export const grepToolSystemPromptContribution = {
	snippet: "Search file contents (regex/literal) across paths with structured results; respects .gitignore",
	// The eval-only grep guideline (system-prompt.ts getEvalOnlyGrepGuideline) carries the pagination rule once.
	guidelines: [] as string[],
	fullGuidelines: [
		"Use tool.grep for content search instead of rg/grep in a shell; paginate with skip and narrow with glob/path when a page is full",
	],
};
export interface GrepToolDetails {
	version: 1;
	engine: "native" | "rg";
	status: "ok" | "noMatch" | "pageEnd" | "partial";
	/** False when a timeout or a coverage gap left candidate files (or parts of them) unsearched; status is then "partial". */
	complete: boolean;
	/** Pass as `resume` to continue a timed-out walk after its last covered file; null when there is nothing to resume. */
	resume: string | null;
	/** The `resume` this call continued from, if any. */
	resumedAfter: string | null;
	timeoutMs: number;
	cwd: string;
	paths: string[];
	matches: GrepEngineMatch[];
	fileMatches: Array<{ path: string; count: number | null }>;
	matchCount: number | null;
	fileCount: number;
	skip: number;
	nextSkip: number | null;
	fileLimitReached: boolean;
	perFileLimitReached: boolean;
	totalLimitReached: boolean;
	scan: Omit<GrepEngineResult, "matches" | "fileCounts">;
	truncation?: TruncationResult;
	linesTruncated?: boolean;
}
/** @deprecated No longer honored; removed next release. Use the engine-backed local tool. */
export interface GrepOperations {
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	readFile: (absolutePath: string) => Promise<string> | string;
}
export interface GrepToolOptions {
	filesystemPolicy?: FilesystemPolicyChecker;
	/** Operation layer and policy gate. Default: the process-wide local machine. */
	machine?: ToolMachine;
}

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails> {
	if (options && "operations" in options)
		throw new TypeError("GrepToolOptions.operations is deprecated and no longer supported; removed next release");
	const machine = options?.machine ?? defaultToolMachine();
	return {
		...(options?.filesystemPolicy !== undefined ? { serverPinned: true } : {}),
		name: "grep",
		workspaceEffect: "read",
		label: "grep",
		exposure: "eval",
		description:
			"Search file contents by pattern and path (from eval, call it as tool.grep({ pattern, path })). Supports regex/literal patterns, file pages with skip, context, count/files modes, and structured results. Respects .gitignore. Defaults: limit 100 (matches per page in total, dealt round-robin across that page's files, so 20 files get 5 each), timeoutMs 30000. A page holds at most min(20, limit) files, and content mode stops at 20 matches per file (200 when path is one file); skip pages through files and is ignored when path is one file. A search that timed out or could not cover every file is never a no-match answer: its first line starts with INCOMPLETE, states why and how many candidate files were searched, and details.complete is false; pass the resume value it gives as resume (same pattern and path) to continue the ordered walk after the last file it covered.",
		promptSnippet: grepToolSystemPromptContribution.snippet,
		promptGuidelines: grepToolSystemPromptContribution.guidelines,
		fullPromptGuidelines: grepToolSystemPromptContribution.fullGuidelines,
		parameters: grepSchema,
		async execute(_id, input, signal, _update, ctx) {
			const started = Date.now();
			if (!input.pattern) throw new Error("Pattern must not be empty");
			const admitted = machine.begin("files.grep", input, signal);
			if (admitted !== undefined) await admitted;
			const requested = input.path === undefined ? ["."] : Array.isArray(input.path) ? input.path : [input.path];
			if (!requested.length || requested.some((p) => typeof p !== "string" || !p.length))
				throw new Error("path must be a non-empty string or array of non-empty strings");
			const limit = input.limit ?? 100;
			if (!Number.isInteger(input.skip ?? 0) || (input.skip ?? 0) < 0)
				throw new Error("skip must be a non-negative integer");
			if (!Number.isInteger(limit) || limit <= 0) throw new Error("limit must be a positive integer");
			if (input.resume === "") throw new Error("resume must be a non-empty string");
			const timeoutMs = input.timeoutMs ?? 30000;
			const workingCwd = ctx?.cwd || cwd;
			const { paths, missingPaths, excludesEntry, lineStart, lineEnd, singleFile } = await resolveGrepRoots(
				machine,
				requested,
				workingCwd,
				options?.filesystemPolicy,
			);
			const skip = singleFile ? 0 : (input.skip ?? 0);
			const mode = input.mode ?? "content";
			const pageSize = Math.min(20, limit);
			const cap = singleFile ? 200 : 20;
			const before = input.before ?? input.context ?? 0;
			const after = input.after ?? input.context ?? 0;
			const request: GrepEngineRequest = {
				pattern: input.pattern,
				paths,
				cwd: workingCwd,
				glob: input.glob === undefined ? undefined : Array.isArray(input.glob) ? input.glob : [input.glob],
				type: input.type,
				ignoreCase: input.ignoreCase,
				literal: input.literal,
				multiline: input.multiline ?? (input.pattern.includes("\n") || input.pattern.includes("\\n")),
				hidden: input.hidden,
				gitignore: input.gitignore,
				contextBefore: before,
				contextAfter: after,
				maxColumns: GREP_MAX_LINE_LENGTH,
				timeoutMs,
				resumeAfter: input.resume,
				lineStart,
				lineEnd,
				mode,
			};
			// A policy that may prune below these roots needs the engine that walks in JS: rg drops those files before
			// anything is counted or searched, which the native engine cannot be asked to do (omo#12466).
			const exclusion = excludesEntry;
			if (exclusion) request.excludeEntry = (canonicalPath) => exclusion(canonicalPath, "grep");
			let engine = exclusion ? createRgEngine() : await resolveGrepEngine();
			let preselection: GrepEngineResult | undefined;
			let selected: string[] = [];
			let more = false;
			if (!singleFile) {
				const first = await searchPattern(
					engine,
					// Keep part of the budget so a walk that times out still leaves time to read the files it found.
					{
						...request,
						mode: "files",
						maxCount: skip + pageSize + 1,
						timeoutMs: mode === "files" ? timeoutMs : timeoutMs - Math.min(3000, Math.floor(timeoutMs / 10)),
					},
					signal,
				);
				engine = first.engine;
				preselection = first.result;
				selected = first.result.fileCounts.slice(skip, skip + pageSize).map((file) => file.path);
				more = first.result.fileCounts.length > skip + selected.length;
			}
			let result: GrepEngineResult;
			if (!singleFile && !selected.length) result = preselection!;
			else if (mode === "files" && preselection)
				result = { ...preselection, fileCounts: preselection.fileCounts.slice(skip, skip + pageSize) };
			else {
				const response = await searchPattern(
					engine,
					{
						...request,
						paths: singleFile ? paths : selected.map((path) => resolve(workingCwd, path)),
						resumeAfter: undefined,
						maxCountPerFile: mode === "content" ? cap + 1 : undefined,
						timeoutMs: Math.max(0, timeoutMs - (Date.now() - started)),
					},
					signal,
				);
				engine = response.engine;
				result = response.result;
			}
			let matches: GrepEngineMatch[] = [];
			let fileMatches: Array<{ path: string; count: number | null }> = [];
			let perFileLimitReached = false;
			let totalLimitReached = false;
			if (mode === "content")
				({ matches, fileMatches, perFileLimitReached, totalLimitReached } = admitContent(result.matches, {
					limit,
					cap,
					before,
					after,
				}));
			else if (singleFile || selected.length)
				fileMatches = result.fileCounts.map(({ path, count }) => ({ path, count }));
			const { matches: _matches, fileCounts: _fileCounts, ...scan } = preselection ?? result;
			scan.missingPaths = missingPaths;
			scan.elapsedMs = Date.now() - started;
			scan.effectivePattern = result.effectivePattern;
			scan.patternKind = result.patternKind;
			scan.regexEngine = result.regexEngine;
			scan.timedOut ||= result.timedOut;
			if (result.timedOut && preselection) scan.warnings = [...scan.warnings, ...result.warnings];
			const walk = preselection ?? result;
			if (result !== walk && result.timedOut && mode !== "files") {
				// Files the walk matched but the timed-out second phase never read stay visible, listed by path.
				const read = result.resumeAfter;
				for (const path of selected)
					if (read === null || pathOrder(path, read) > 0) fileMatches.push({ path, count: null });
			}
			const partial = scan.timedOut || scan.prefixSearched > 0 || scan.skippedOversized > 0;
			// Everything up to the cursor has been reported; a full page resumes after its last file.
			const resume =
				more && scan.timedOut
					? (selected.at(-1) ?? null)
					: walk.timedOut
						? (walk.resumeAfter ?? input.resume ?? null)
						: null;
			const details: GrepToolDetails = {
				version: 1,
				engine: engine.name,
				status: partial ? "partial" : fileMatches.length ? "ok" : skip ? "pageEnd" : "noMatch",
				complete: !partial,
				resume,
				resumedAfter: input.resume ?? null,
				timeoutMs,
				cwd: workingCwd,
				paths,
				matches,
				fileMatches,
				matchCount: mode === "files" ? null : fileMatches.reduce((n, file) => n + (file.count ?? 0), 0),
				fileCount: fileMatches.length,
				skip,
				nextSkip: more ? skip + selected.length : null,
				fileLimitReached: more,
				perFileLimitReached,
				totalLimitReached,
				scan,
				linesTruncated: matches.some((row) => row.truncated),
			};
			return { content: formatGrepContent(details), details };
		},
		...grepRenderers,
	};
}
export function createGrepTool(cwd: string, options?: GrepToolOptions): AgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
