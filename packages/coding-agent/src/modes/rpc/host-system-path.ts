/**
 * The system directories a macOS host's PATH must reach, whoever launched the host (senpi#8027).
 *
 * Every child of the host - the bash tool, eval kernels, tool children - inherits the host's
 * `process.env`. A host started by launchd or an app with a hand-built PATH (a LaunchAgent's
 * `$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`) lacks `/usr/sbin` and `/sbin`,
 * so `scutil`, `sysctl` and `lsof` were "command not found" in every session on that host, while a
 * host started from a login shell had them: `path_helper(8)` had already run there.
 *
 * The host therefore applies path_helper's sources once at startup: `/etc/paths`, then every file
 * in `/etc/paths.d` in lexical order, one directory per line. Unlike path_helper, which puts those
 * directories first, the entries the launcher chose stay first and in their order: a missing system
 * directory is appended, and one already present is not repeated. No login shell runs per command.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const PATHS_FILE = "/etc/paths";
const PATHS_DIR = "/etc/paths.d";

/** The reads path_helper does; injected so the merge is testable without the machine's own files. */
export interface SystemPathFiles {
	/** The file's text, or undefined when it cannot be read (absent, a directory, no permission). */
	readFile(path: string): Promise<string | undefined>;
	/** The directory's entry names, or an empty list when it cannot be read. */
	readDir(path: string): Promise<readonly string[]>;
}

/** The directories path_helper would list, in its order: `/etc/paths`, then `/etc/paths.d/*` by name. */
async function systemPathEntries(files: SystemPathFiles): Promise<string[]> {
	const names = [...(await files.readDir(PATHS_DIR))].sort();
	const texts = await Promise.all([PATHS_FILE, ...names.map((name) => join(PATHS_DIR, name))].map(files.readFile));
	return texts.flatMap((text) => (text ?? "").split("\n").map((line) => line.trim()));
}

/**
 * Appends the darwin system directories `env.PATH` lacks, in path_helper's order, after the entries
 * it already has. Any other platform's `env` is left exactly as it is.
 */
export async function normalizeHostSystemPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	files: SystemPathFiles = {
		readFile: (path) => readFile(path, "utf8").catch(() => undefined),
		readDir: (path) => readdir(path).catch(() => []),
	},
): Promise<void> {
	if (platform !== "darwin") return;
	const current = env.PATH ?? "";
	const present = new Set(current.split(":"));
	const missing: string[] = [];
	for (const entry of await systemPathEntries(files)) {
		if (entry.length === 0 || present.has(entry)) continue;
		present.add(entry);
		missing.push(entry);
	}
	if (missing.length === 0) return;
	env.PATH = current.length === 0 ? missing.join(":") : `${current}:${missing.join(":")}`;
}
