import { access, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { automountTriggerPathSync, withResolutionDeadline } from "@code-yeongyu/senpi-machine-ops";
import { RpcSessionRegistryError } from "./session-registry-types.ts";

/** A path under an unmounted automount trigger names nothing on this machine; probing it would park the host thread. */
export function outsideThisMachine(path: string): boolean {
	return automountTriggerPathSync(path) !== undefined;
}

/**
 * Refuse a session whose cwd or file lies under an unmounted automount trigger (senpi#4565): a path of another
 * machine (a Linux `/home/<user>/...` handed to a macOS host) names nothing here, and every synchronous probe of it
 * would park the host thread. Kept apart from `session-path-key.ts`, which the lifecycle supervisor loads: the
 * registry error type would pull the extension types into its startup graph (`test/supervisor-import-graph.test.ts`).
 */
export function assertSessionPathsOnThisMachine(profile: {
	readonly cwd: string;
	readonly sessionPath?: string;
}): void {
	for (const path of [profile.cwd, profile.sessionPath]) {
		if (path !== undefined && outsideThisMachine(path))
			throw new RpcSessionRegistryError("invalid_path", undefined, { reason: "automount_not_mounted", path });
	}
}

/**
 * The directories of these session files that are gone: a session there can never persist again. Checked off the host
 * thread (senpi#4565): a directory under an unmounted automount is gone, and one that does not answer within the
 * resolution deadline counts as present, so a hung mount never ends a session or parks the host.
 */
export async function removedSessionDirectories(sessionFiles: readonly string[]): Promise<ReadonlySet<string>> {
	const removed = new Set<string>();
	await Promise.all(
		[...new Set(sessionFiles.map((file) => dirname(file)))].map(async (directory) => {
			if (automountTriggerPathSync(directory) !== undefined) {
				removed.add(directory);
				return;
			}
			const gone = await withResolutionDeadline(
				access(directory).then(
					() => false,
					() => true,
				),
			);
			if (gone === true) removed.add(directory);
		}),
	);
	return removed;
}

/** The "transcript directory is gone" test over a set {@link removedSessionDirectories} answered. */
export function sessionDirectoryRemovedIn(removed: ReadonlySet<string>): (sessionFile: string) => boolean {
	return (sessionFile) => removed.has(dirname(sessionFile));
}

/**
 * {@link canonicalSessionPath} off the host thread (senpi#4565): the same key, with every check bounded by the
 * resolution deadline. A component that does not answer is treated as missing, so a hung mount yields the given
 * spelling's key instead of a parked host.
 */
export async function canonicalSessionPathAsync(path: string): Promise<string> {
	const absolutePath = resolve(path);
	const missing: string[] = [];
	let existing = absolutePath;
	const present = async (candidate: string): Promise<boolean> =>
		automountTriggerPathSync(candidate) === undefined &&
		(await withResolutionDeadline(
			access(candidate).then(
				() => true,
				() => false,
			),
		)) === true;
	while (!(await present(existing))) {
		const parent = dirname(existing);
		if (parent === existing) return absolutePath;
		missing.unshift(basename(existing));
		existing = parent;
	}
	const real = await withResolutionDeadline(realpath(existing).catch(() => undefined));
	return typeof real === "string" ? join(real, ...missing) : absolutePath;
}
