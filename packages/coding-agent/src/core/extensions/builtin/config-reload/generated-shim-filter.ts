import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { generatedShimTarget } from "../../../generated-shim-banner.ts";
import { globalDefaultExtensionIds } from "../global-default-extension-ids.ts";

function isInsideExtensionsDirectory(path: string, agentDir: string): boolean {
	return resolve(dirname(path)) === resolve(agentDir, "extensions");
}

function isGeneratedShim(path: string): boolean {
	try {
		return generatedShimTarget(readFileSync(path, "utf-8")) !== undefined;
	} catch {
		return false;
	}
}

// The seed step rewrites a missing default shim on the next start, so a removal is the same sibling churn as a rewrite:
// an engine from before senpi#7782 deletes the shim as dead because the bundle-only package has no builtin module.
function isRemovedGlobalDefaultShim(path: string): boolean {
	const name = basename(path);
	return globalDefaultExtensionIds.some((id) => name === `${id}.js`) && !existsSync(path);
}

/**
 * Drops changes to senpi's own generated global-default extension shims.
 *
 * The shim records the running build's absolute module path, so two sessions
 * that reached the same build by different paths (npm bin symlink versus the
 * real checkout), or two genuinely different builds, rewrite it in a loop:
 * every rewrite reloads every other session, which rewrites it back. A running
 * session already loaded its own extensions, so another session's shim rewrite
 * is never a reason to reload. Content-based like the routine-settings filter,
 * because the self-write tracker is process-local and cannot see siblings.
 *
 * A shim the user replaced with real content loses the banner and is watched
 * again. A removed default shim is dropped too: the next reload would only seed
 * it again, which is what another session's removal turns into a reload loop.
 */
export function excludeGeneratedExtensionShims(paths: readonly string[], agentDir: string): string[] {
	return paths.filter(
		(path) =>
			!(isInsideExtensionsDirectory(path, agentDir) && (isGeneratedShim(path) || isRemovedGlobalDefaultShim(path))),
	);
}
