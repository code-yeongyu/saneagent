import { join } from "node:path";
import type { FileOwnership, Owner } from "./ownership.ts";
import { collectRecordedWrites, type RecordedWritesContext } from "./recorded-writes.ts";
import { type FileSignature, sameSignature } from "./scan-boundaries.ts";
import { type ChangedFile, withoutCeded, type WrittenFilesChange, type WrittenFilesSelection } from "./window.ts";
import type { ScannedFiles } from "./workspace-scan.ts";

export interface DiffScanContext extends RecordedWritesContext {
	readonly ownership: FileOwnership;
}

export async function diffAndClaimScan(
	ctx: DiffScanContext,
	baseline: ScannedFiles,
	scan: ScannedFiles,
	owner: Owner,
	select: (changed: readonly ChangedFile[]) => Promise<WrittenFilesSelection>,
	taken: ReadonlySet<string>,
	recorded: ReadonlySet<string>,
): Promise<{ readonly change: WrittenFilesChange; readonly nextBaseline: ScannedFiles }> {
	const next = new Map(scan.files);
	const files: ChangedFile[] = [];
	for (const [path, signature] of scan.files) {
		const before = baseline.files.get(path);
		if (before !== undefined && sameSignature(before, signature)) continue;
		if (ctx.ownership.owned(path) || taken.has(path)) {
			setEntry(next, path, before);
			continue;
		}
		const absolutePath = join(ctx.cwd, path);
		const hooked = ctx.hooked.get(path);
		if (hooked !== undefined) {
			ctx.hooked.delete(path);
			if (sameSignature(hooked, signature)) continue;
			const current = await ctx.stat(absolutePath);
			if (current === undefined) {
				next.delete(path);
				continue;
			}
			next.set(path, current);
			if (sameSignature(hooked, current)) continue;
		}
		files.push({ path, absolutePath });
	}
	if (recorded.size > 0) await collectRecordedWrites(ctx, recorded, taken, files, next);
	files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	const selected = await select(files);
	const ceded = selected.listed.filter((file) => taken.has(file.path) || ctx.ownership.owned(file.path));
	const selection = withoutCeded(selected, ceded);
	for (const file of owner.closed ? selected.listed : ceded) setEntry(next, file.path, baseline.files.get(file.path));
	if (selection.hooks && !owner.closed) {
		for (const file of selection.listed) {
			const advanced = next.get(file.path);
			if (advanced === undefined) continue;
			ctx.ownership.claim(file.path, {
				owner,
				started: false,
				contested: false,
				before: baseline.files.get(file.path),
				advanced,
			});
		}
	}
	return {
		change: { kind: "changed", selection },
		nextBaseline: { files: next, head: scan.head, tracked: scan.tracked },
	};
}

export function setEntry(files: Map<string, FileSignature>, path: string, signature: FileSignature | undefined): void {
	if (signature === undefined) files.delete(path);
	else files.set(path, signature);
}
