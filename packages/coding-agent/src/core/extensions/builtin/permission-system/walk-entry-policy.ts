import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import type { FilesystemPolicy } from "../../types.ts";
import { createPathIdentity, type PathIdentity } from "./path-identity.ts";
import type { PermissionService } from "./service.ts";

export interface WalkEntryPolicySource {
	readonly service: () => PermissionService | null;
	readonly cwd: () => string | undefined;
}

/**
 * Deny rules reach every entry a search or listing walks, not only the root it was called with: a grep, find, glob or
 * ls rooted above a denied path leaves out each denied file and directory, so it is neither listed nor opened. An
 * entry is judged by the same decision a direct call on it gets, under every spelling that decision would see: as
 * walked, as resolved through symlinks, relative to the working directory, and by its canonical identity (on-disk
 * case and the volume's case folding), so a rule written for another spelling of the same directory still holds.
 * Until the service is attached nothing can be cleared, so every entry is left out.
 */
export function createWalkEntryPolicy(
	source: WalkEntryPolicySource,
	identity: PathIdentity = processPathIdentity(),
): FilesystemPolicy {
	return {
		check: () => ({ allow: true }),
		prunesBelow: (_root, toolName) => source.service()?.hasDenyRule(walkPermissions(toolName)) ?? true,
		excludesEntry: (walked, toolName) => {
			const service = source.service();
			if (service === null) return true;
			const spellings = walkEntrySpellings(walked, source.cwd());
			const canonical = canonicalIdentity(identity, walked);
			const options = canonical === undefined ? {} : { identity: { canonical: [canonical] } };
			return walkPermissions(toolName).some(
				(permission) => service.dispatchDecision(permission, spellings, options).action === "deny",
			);
		},
	};
}

/** The permissions a walked entry is judged under: grep reads what it walks, the listing tools only name it. */
function walkPermissions(toolName: string): readonly string[] {
	return toolName === "grep" ? ["grep", "read"] : ["list"];
}

function walkEntrySpellings(walked: string, cwd: string | undefined): string[] {
	let resolved = walked;
	try {
		resolved = realpathSync.native(walked);
	} catch {
		// A missing or unreadable entry is judged as walked.
	}
	const spellings = new Set([walked, resolved]);
	if (cwd !== undefined) for (const path of [walked, resolved]) spellings.add(relative(cwd, path) || ".");
	return [...spellings];
}

function canonicalIdentity(identity: PathIdentity, walked: string) {
	try {
		return identity.canonical(walked);
	} catch {
		return undefined;
	}
}

function processPathIdentity(): PathIdentity {
	return createPathIdentity({
		realpathNative: (value) => realpathSync.native(value),
		lstat: (value, options) => (options ? lstatSync(value, options) : lstatSync(value, { bigint: true })),
		readlink: (value) => readlinkSync(value),
		pathApi: { join, dirname, basename, isAbsolute, sep, win32Resolve: win32.resolve },
		platform: process.platform,
	});
}
