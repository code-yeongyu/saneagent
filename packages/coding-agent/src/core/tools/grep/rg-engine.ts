import { spawn } from "node:child_process";
import { ensureTool } from "../../../utils/tools-manager.ts";
import { type GrepEngine, GrepEngineError, type GrepEngineRequest, type GrepEngineResult } from "./engine.ts";
import { matcherFlags, walkerFlags } from "./rg/args.ts";
import { commandLineOverflow } from "./rg/argv.ts";
import { type Candidate, enumerateCandidates, resolveRoots } from "./rg/enumerate.ts";
import { pathOrder } from "./rg/paths.ts";
import { createRgRunner, type RgEngineOptions, SearchTimeout } from "./rg/process.ts";
import { searchSegments } from "./rg/segments.ts";

export type { RgEngineOptions } from "./rg/process.ts";

/** A recursive rg walk per ordered segment, never a second implementation of ignore rules. */
class RgGrepEngine implements GrepEngine {
	readonly name = "rg" as const;
	private readonly launch: NonNullable<RgEngineOptions["spawn"]>;
	private readonly now: () => number;
	private readonly batchBudget: number | undefined;

	constructor(options: RgEngineOptions = {}) {
		this.launch = options.spawn ?? spawn;
		this.now = options.now ?? Date.now;
		this.batchBudget = options.batchBudget;
	}

	async search(request: GrepEngineRequest, signal?: AbortSignal): Promise<GrepEngineResult> {
		const started = this.now();
		const deadline = started + (request.timeoutMs ?? 30_000);
		const result: GrepEngineResult = {
			matches: [],
			fileCounts: [],
			counts: { matches: request.mode === "files" ? null : 0, files: 0, exact: true },
			filesSearched: 0,
			filesTotal: null,
			resumeAfter: null,
			limitReached: false,
			perFileLimitReached: false,
			skippedOversized: 0,
			prefixSearched: 0,
			skippedBinary: 0,
			missingPaths: [],
			warnings: [],
			timedOut: false,
			elapsedMs: 0,
			effectivePattern: request.pattern,
			patternKind: request.literal ? "literal" : "regex",
			regexEngine: request.pcre2 ? "pcre2" : "rust",
		};
		const check = () => {
			if (signal?.aborted) throw new GrepEngineError("ABORTED", "Grep search aborted");
			if (this.now() >= deadline) throw new SearchTimeout();
		};
		const overflow = commandLineOverflow([request.pattern]);
		if (overflow)
			throw new GrepEngineError(
				"INVALID_PATTERN",
				`Pattern is too long to pass to ripgrep: ${overflow}. Shorten it.`,
			);
		let ordered: Candidate[] | undefined;
		let skipped = 0;
		try {
			check();
			const roots = await resolveRoots(request, result);
			check();
			const executable = await ensureTool("rg");
			if (!executable)
				throw new GrepEngineError("ENGINE_UNAVAILABLE", "ripgrep is unavailable and could not be downloaded");
			const walk = walkerFlags(request);
			const matcher = matcherFlags(request);
			const run = createRgRunner({
				executable,
				launch: (command, args, options) => this.launch(command, args, options),
				now: () => this.now(),
				deadline,
				signal,
				check,
			});
			ordered = await enumerateCandidates({
				roots,
				cwd: request.cwd,
				walk,
				run,
				check,
				result,
				excludes: request.excludeEntry,
				budget: this.batchBudget,
			});
			const cursor = request.resumeAfter;
			const candidates =
				cursor === undefined ? ordered : ordered.filter((candidate) => pathOrder(candidate.display, cursor) > 0);
			// Ordinals stay global, so the walk position and counts cover the prefix an earlier call already searched.
			skipped = ordered.length - candidates.length;
			result.filesSearched = skipped;
			result.skippedBinary = candidates.filter((candidate) => candidate.binary).length;
			await searchSegments({ candidates, request, walk, matcher, run, check, result, budget: this.batchBudget });
		} catch (error) {
			if (!(error instanceof SearchTimeout)) throw error;
			result.timedOut = true;
			result.warnings.push({
				code: "TIMED_OUT",
				message: `Timed out after ${request.timeoutMs ?? 30_000} ms; showing the completed ordered prefix.`,
			});
		}
		result.filesTotal = ordered?.length ?? null;
		if (result.filesTotal === null || result.filesSearched < result.filesTotal)
			result.resumeAfter =
				ordered && result.filesSearched > skipped
					? ordered[result.filesSearched - 1].display
					: (request.resumeAfter ?? null);
		result.counts.exact = !result.limitReached && !result.perFileLimitReached && !result.timedOut;
		result.elapsedMs = Math.max(0, this.now() - started);
		return result;
	}
}

export function createRgEngine(options: RgEngineOptions = {}): GrepEngine {
	return new RgGrepEngine(options);
}
