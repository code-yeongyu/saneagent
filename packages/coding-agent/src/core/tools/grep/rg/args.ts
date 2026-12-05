import type { GrepEngineRequest } from "../engine.ts";
import { argvCost } from "./argv.ts";
import type { Candidate } from "./enumerate.ts";

export function walkerFlags(request: GrepEngineRequest): string[] {
	const args: string[] = [];
	if (request.hidden ?? true) args.push("--hidden");
	if (!(request.gitignore ?? true)) args.push("--no-ignore");
	else args.push("--no-require-git");
	// The contract makes exclusions win regardless of their position in the request.
	for (const glob of request.glob?.filter((glob) => !glob.startsWith("!")) ?? []) args.push("-g", glob);
	for (const glob of request.glob?.filter((glob) => glob.startsWith("!")) ?? []) args.push("-g", glob);
	if (request.type) args.push("--type", request.type);
	if (request.hidden ?? true) args.push("-g", "!.git");
	return args;
}

export function matcherFlags(request: GrepEngineRequest): string[] {
	// Disable BOM-driven transcoding: the frozen contract searches bytes, not decoded UTF-16.
	const args = ["--json", "--line-number", "--color=never", "--encoding", "none"];
	if (request.ignoreCase) args.push("-i");
	if (request.literal) args.push("-F");
	if (request.multiline) args.push("-U");
	if (request.contextBefore !== undefined) args.push("-B", String(request.contextBefore));
	if (request.contextAfter !== undefined) args.push("-A", String(request.contextAfter));
	if (request.pcre2) args.push("--pcre2");
	if (request.mode === "files") args.push("-m", "1");
	else if (
		(request.mode ?? "content") === "content" &&
		request.maxCountPerFile !== undefined &&
		request.lineStart === undefined &&
		request.lineEnd === undefined
	)
		args.push("-m", String(request.maxCountPerFile + 1));
	return args;
}

export function argumentCost(candidate: Candidate, platform: NodeJS.Platform = process.platform): number {
	return argvCost(candidate.absolute, platform);
}

/**
 * One launch over enumerated candidates named as explicit paths. rg searches a named file
 * as-is (no walk, ignore, glob, type or size filter), so enumeration stays the only filter
 * and no launch re-walks a root (senpi#8024).
 */
export function segmentFlags(segment: Candidate[], pattern: string, walk: string[], matcher: string[]): string[] {
	// A memory map would make a large file's resident size grow to the whole file; the read buffer keeps it bounded.
	const limits = ["--sort", "path", "--no-mmap", ...walk];
	return [...matcher, ...limits, "--", pattern, ...segment.map((candidate) => candidate.absolute)];
}
