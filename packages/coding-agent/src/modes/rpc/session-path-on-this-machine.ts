import { automountTriggerPathSync } from "@code-yeongyu/senpi-machine-ops";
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
