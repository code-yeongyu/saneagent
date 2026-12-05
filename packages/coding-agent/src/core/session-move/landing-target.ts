/**
 * Whether two spellings of a move's landing target name one session file (senpi#4016). The target is joined from the
 * session folder as an import names it, so one folder reached through a symbolic link, or named in another letter case
 * or Unicode form on a file system that folds names, spells the same file another way. A move lands once, at one
 * file, so a retry into that file must not be fenced as another target.
 */
import { basename, dirname, join } from "node:path";
import { EVERY_FOLDING, foldedName, type NameFolding, probeNameFolding } from "./name-folding.ts";
import { realSessionPath } from "./session-lock.ts";

export type FoldingProbe = (folder: string) => Promise<NameFolding>;

/** The target with its folder resolved through every link; a folder that is not there yet stays as written. */
const realTarget = async (target: string): Promise<string> =>
	join(await realSessionPath(dirname(target)), basename(target));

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
