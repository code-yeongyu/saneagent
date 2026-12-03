import type { TextContent } from "@earendil-works/pi-ai";
import { modelOnlyText } from "../model-only-text.ts";
import type { GrepToolDetails } from "./index.ts";

export function displayPath(path: string): string {
	return /[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path;
}

/**
 * The first line of an incomplete search (status "partial"): why it stopped short, how much of the ordered walk it
 * covered, and how to continue. Undefined for a complete search. Tolerates details recorded before these fields existed.
 */
export function incompleteHeadline(result: GrepToolDetails): string | undefined {
	if (result.status !== "partial") return undefined;
	const scan = result.scan;
	const why: string[] = [];
	if (scan.timedOut)
		why.push(typeof result.timeoutMs === "number" ? `timed out after ${result.timeoutMs} ms` : "timed out");
	if (scan.prefixSearched) why.push(`only the first 4 MiB of ${scan.prefixSearched} large file(s) searched`);
	if (scan.skippedOversized) why.push(`${scan.skippedOversized} large file(s) could not be read`);
	const covered =
		typeof scan.filesTotal === "number"
			? `searched ${scan.filesSearched} of ${scan.filesTotal} candidate files`
			: `searched ${scan.filesSearched} files before the file walk finished (total unknown)`;
	const unread = unreadFiles(result);
	const next =
		typeof result.resume === "string"
			? `continue with resume: ${JSON.stringify(result.resume)}`
			: unread
				? `grep the ${unread} file(s) listed without lines directly to read them`
				: scan.timedOut
					? "raise timeoutMs or narrow path/glob to cover the rest"
					: "read those files directly to see the content that was not searched";
	return `INCOMPLETE (${why.join("; ")}): ${covered}; ${next}.`;
}

/** Matching files whose lines the timed-out second phase never read; listed by path with no count. */
function unreadFiles(result: GrepToolDetails): number {
	return result.matchCount === null ? 0 : result.fileMatches.filter((file) => file.count === null).length;
}

/** now supplies the elapsed duration, allowing deterministic text in renderer tests. */
export function formatGrepContent(
	result: GrepToolDetails,
	{ now = () => result.scan.elapsedMs }: { now?: () => number } = {},
): TextContent[] {
	const headline = incompleteHeadline(result);
	const blocks: string[] = headline ? [headline] : [];
	if (result.matches.length) {
		for (const file of result.fileMatches) {
			const rows = result.matches.filter((match) => match.path === file.path);
			blocks.push(
				[displayPath(file.path), ...rows.map((row) => `${row.line}${row.isContext ? "-" : ":"} ${row.text}`)].join(
					"\n",
				),
			);
		}
	} else if (result.fileCount) {
		blocks.push(
			result.fileMatches
				.map((file) => (file.count === null ? displayPath(file.path) : `${displayPath(file.path)}: ${file.count}`))
				.join("\n"),
		);
	} else if (headline) blocks.push("0 matches in the files searched so far.");
	else
		blocks.push(
			result.status === "pageEnd"
				? `No more results (skip=${result.skip})`
				: result.resumedAfter
					? `No matches found after ${JSON.stringify(result.resumedAfter)}`
					: "No matches found",
		);
	const notes: string[] = [];
	const scan = result.scan;
	if (scan.skippedBinary) notes.push(`Skipped ${scan.skippedBinary} binary file(s).`);
	if (scan.missingPaths.length)
		notes.push(`Skipped missing path(s): ${scan.missingPaths.map(displayPath).join(", ")}`);
	if (scan.regexEngine === "pcre2")
		notes.push("Regex unsupported by the native engine; matched with ripgrep --pcre2.");
	if (scan.patternKind === "literal") notes.push(`Pattern searched literally: ${scan.effectivePattern}`);
	if (scan.patternKind === "sanitized") notes.push(`Pattern sanitized: ${scan.effectivePattern}`);
	const incomplete = headline
		? ` complete=false total=${scan.filesTotal ?? "unknown"} resume=${typeof result.resume === "string" ? JSON.stringify(result.resume) : "none"}`
		: "";
	const footer = `[grep: matches=${result.matchCount ?? "n/a"} files=${result.fileCount} searched=${scan.filesSearched} elapsedMs=${Math.max(0, Math.round(now()))} engine=${result.engine} nextSkip=${result.nextSkip ?? "none"}${incomplete}]`;
	const body = `${blocks.join("\n\n")}\n${notes.length ? `\n${notes.join("\n")}` : ""}`;
	return [{ type: "text", text: body }, modelOnlyText(footer)];
}
