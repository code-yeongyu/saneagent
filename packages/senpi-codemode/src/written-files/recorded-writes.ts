import { join } from "node:path";
import type { FileOwnership, Owner } from "./ownership.ts";
import { type FileSignature, sameSignature } from "./scan-boundaries.ts";
import { SOURCE_FILE_MAX_BYTES } from "./source-file.ts";
import { type ChangedFile, withoutCeded, type WrittenFilesChange, type WrittenFilesSelection } from "./window.ts";
import type { ScanFs } from "./workspace-fs.ts";

export interface RecordedWritesContext {
	readonly cwd: string;
	readonly ownership: FileOwnership;
	readonly hooked: Map<string, FileSignature>;
	readonly stat: ScanFs["stat"];
	readonly workspacePath: (absolutePath: string) => string | undefined;
}

async function collectRecordedWrites(
	ctx: RecordedWritesContext,
	recorded: ReadonlySet<string>,
	taken: ReadonlySet<string>,
	files: ChangedFile[],
	signatures: Map<string, FileSignature>,
): Promise<void> {
	const seen = new Set(files.map((file) => file.path));
	for (const rawPath of recorded) {
		const path = ctx.workspacePath(rawPath);
		if (path === undefined || seen.has(path)) continue;
		if (ctx.ownership.owned(path) || taken.has(path)) continue;
		const absolutePath = join(ctx.cwd, path);
		const current = await ctx.stat(absolutePath);
		if (current === undefined || current.size > SOURCE_FILE_MAX_BYTES) continue;
		const hooked = ctx.hooked.get(path);
		if (hooked !== undefined) {
			ctx.hooked.delete(path);
			if (sameSignature(hooked, current)) continue;
		}
		seen.add(path);
		signatures.set(path, current);
		files.push({ path, absolutePath });
	}
}

export async function settleRecordedWrites(
	ctx: RecordedWritesContext,
	owner: Owner,
	select: (changed: readonly ChangedFile[]) => Promise<WrittenFilesSelection>,
	taken: ReadonlySet<string>,
	recorded: ReadonlySet<string>,
): Promise<WrittenFilesChange> {
	const files: ChangedFile[] = [];
	const signatures = new Map<string, FileSignature>();
	await collectRecordedWrites(ctx, recorded, taken, files, signatures);
	files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	const selected = await select(files);
	const ceded = selected.listed.filter((file) => taken.has(file.path) || ctx.ownership.owned(file.path));
	const selection = withoutCeded(selected, ceded);
	if (selection.hooks && !owner.closed) {
		for (const file of selection.listed) {
			const advanced = signatures.get(file.path);
			if (advanced === undefined) continue;
			ctx.ownership.claim(file.path, { owner, started: false, contested: false, before: undefined, advanced });
		}
	}
	return { kind: "changed", selection };
}
