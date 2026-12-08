import { relative } from "node:path";
import type { ExtensionContext } from "../../types.ts";
import type { ExecutableHookHandler } from "./types.ts";

/**
 * The one line that tells the person why their project hooks did not run (senpi#8324): an untrusted project's hooks
 * never run, and saying nothing made a skipped hook look like a broken one. Undefined when nothing was held back.
 */
export function untrustedProjectHooksNotice(
	handlers: readonly ExecutableHookHandler[],
	cwd: string,
	projectTrusted: boolean,
): string | undefined {
	if (projectTrusted) return undefined;
	const sources = [
		...new Set(
			handlers.filter((handler) => handler.source.scope === "project").map((handler) => handler.source.sourcePath),
		),
	];
	if (sources.length === 0) return undefined;
	const named = sources.map((source) => (source.startsWith("<") ? source : relative(cwd, source))).join(", ");
	return `Project hooks in ${named} did not run: this project is not trusted. Trust it with /trust (or start with --approve) to run them.`;
}

export function notifyUntrustedProjectHooks(handlers: readonly ExecutableHookHandler[], ctx: ExtensionContext): void {
	const notice = untrustedProjectHooksNotice(handlers, ctx.cwd, ctx.isProjectTrusted());
	if (notice !== undefined) ctx.ui.notify(notice, "warning");
}
