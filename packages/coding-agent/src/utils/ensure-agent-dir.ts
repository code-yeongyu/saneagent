import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const PRIVATE_DIRECTORY_MODE = 0o700;

/**
 * Creates the agent dir, and any parent it has to create, as 0700 whatever the umask (senpi#6560). The RPC host
 * takes the agent dir as its key root and refuses one that group or others can write (`rpc-public-key.ts`), so a
 * directory senpi itself creates must never carry the umask's group bits.
 *
 * Only directories this call created are re-moded. An existing directory keeps its mode: a group-writable one that
 * senpi did not create here is still refused by the key-root check, with its `chmod go-w` hint. One that another
 * process creates between the walk and the `mkdir` (EEXIST) is not ours either and is left alone.
 *
 * The missing ancestors are found by walking up with `lstat`, never by comparing paths with the one a recursive
 * `mkdir` reports: on Windows that report need not spell the path the way `resolve` does (8.3 short names), and a
 * walk that stopped only on a match never ended (#7787 reverted #7160 over the hung Windows RPC smoke).
 */
export function ensureAgentDir(agentDir: string): void {
	for (const directory of missingDirectories(resolve(agentDir))) {
		try {
			mkdirSync(directory, { mode: PRIVATE_DIRECTORY_MODE });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		chmodSync(directory, PRIVATE_DIRECTORY_MODE);
	}
}

function missingDirectories(directory: string): string[] {
	const missing: string[] = [];
	for (let current = directory; lstatSync(current, { throwIfNoEntry: false }) === undefined;) {
		missing.unshift(current);
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return missing;
}
