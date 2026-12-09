import type { ExtensionContext } from "../../../types.ts";
import { loadWebsearchConfig, projectWebsearchConfigPaths } from "./config.ts";
import type { ConfigLoadResult } from "./types.ts";

/**
 * The config a search may run on. One loaded from the project's websearch.json (in `loadedCwd`, the folder it was
 * loaded for) sends the project's key to the project's endpoint, so the search is a gated action: it reads the trust
 * fresh, and a trust withdrawn since the load, or a search with no context to read it from, searches with the user's
 * own config instead. A fresh read that fails rejects, so nothing is sent.
 */
export async function searchableConfig(
	loaded: ConfigLoadResult,
	loadedCwd: string,
	ctx: ExtensionContext | undefined,
): Promise<ConfigLoadResult> {
	if (loaded.source === undefined || !projectWebsearchConfigPaths(loadedCwd).includes(loaded.source)) return loaded;
	if (ctx !== undefined && ((await ctx.refreshProjectTrust?.()) ?? ctx.isProjectTrusted())) return loaded;
	return loadWebsearchConfig({ cwd: loadedCwd, projectTrusted: false });
}
