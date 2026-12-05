import { basename, dirname, join, relative, sep } from "node:path";
import type { FileOwnership } from "./ownership.ts";
import type { FsAccess } from "./scan-boundaries.ts";
import type { ToolCallHold } from "./window.ts";
import { escapesWorkspace } from "./workspace-fs.ts";

export interface ModelCallHoldContext {
	readonly cwd: string;
	readonly ownership: FileOwnership;
	readonly realpath: FsAccess["realpath"];
	readonly workspacePath: (absolutePath: string) => string | undefined;
	readonly noteHooked: (absolutePath: string) => Promise<void>;
}

export async function createModelCallHold(
	ctx: ModelCallHoldContext,
	absolutePath: string,
): Promise<ToolCallHold | undefined> {
	const path = ctx.workspacePath(absolutePath);
	if (path === undefined) return undefined;
	const letGo = [ctx.ownership.holdForCall(path)];
	const named = [absolutePath];
	const real = await realWorkspacePath(ctx.cwd, ctx.realpath, absolutePath);
	if (real !== undefined && real !== path) {
		letGo.push(ctx.ownership.holdForCall(real));
		named.push(join(ctx.cwd, real));
	}
	let held = true;
	return {
		end: async (hooked) => {
			if (!held) return;
			held = false;
			try {
				if (hooked) await Promise.all(named.map((file) => ctx.noteHooked(file)));
			} finally {
				for (const release of letGo) release();
			}
		},
	};
}

async function realWorkspacePath(
	cwd: string,
	realpath: FsAccess["realpath"],
	absolutePath: string,
): Promise<string | undefined> {
	const [root, file, directory] = await Promise.all([
		realpath(cwd),
		realpath(absolutePath),
		realpath(dirname(absolutePath)),
	]);
	const located = file ?? (directory === undefined ? undefined : join(directory, basename(absolutePath)));
	if (root === undefined || located === undefined) return undefined;
	const inside = relative(root, located);
	return inside === "" || escapesWorkspace(inside) ? undefined : inside.split(sep).join("/");
}
