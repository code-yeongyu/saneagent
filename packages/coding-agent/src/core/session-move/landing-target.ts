/**
 * Whether two spellings of a move's landing target name one session file (senpi#4016). The target is joined from the
 * session folder as an import names it, so one folder reached through a symbolic link, or named in another letter case
 * or Unicode form on a file system that folds names, spells the same file another way. A move lands once, at one
 * file, so a retry into that file must not be fenced as another target.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { EVERY_FOLDING, foldedName, type NameFolding, probeNameFolding } from "./name-folding.ts";

export type FoldingProbe = (folder: string) => Promise<NameFolding>;

/**
 * The target with its folder resolved through every link. An import records its target before staging makes the
 * session folder, so a folder not there yet is resolved through its nearest ancestor that is, and the rest re-joined.
 */
async function realTarget(target: string): Promise<string> {
	const missing = [basename(target)];
	let folder = resolve(dirname(target));
	for (;;) {
		const real = await realpath(folder).catch(() => undefined);
		if (real !== undefined) return join(real, ...missing);
		const above = dirname(folder);
		if (above === folder) return resolve(target);
		missing.unshift(basename(folder));
		folder = above;
	}
}

/**
 * Spellings that differ only in what a file system may fold are asked of the target's own file system, never assumed:
 * on one that keeps `Notes` and `notes` apart they are two files, and only one of them is the move's.
 */
export async function sameLandingTarget(
	recorded: string,
	asked: string,
	probe: FoldingProbe = probeNameFolding,
): Promise<boolean> {
	if (recorded === asked) return true;
	const [real, other] = await Promise.all([realTarget(recorded), realTarget(asked)]);
	if (real === other) return true;
	if (foldedName(real, EVERY_FOLDING) !== foldedName(other, EVERY_FOLDING)) return false;
	const folding = await probe(dirname(other));
	return foldedName(real, folding) === foldedName(other, folding);
}
