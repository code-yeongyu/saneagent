import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import type { Skill } from "./skills.ts";

const SCHEME = "skill://";

/**
 * A stable per-session handle for a skill root, so the catalog names a loaded skill without spelling its local
 * path. It is a lookup key for `prepareSkillReadArguments`, not access control or a secrecy guarantee.
 */
export function skillDisplayRoot(root: string, sessionId: string): string {
	const key = createHash("sha256")
		.update(JSON.stringify([sessionId, root]))
		.digest("hex");
	return `${SCHEME}${key}`;
}

export function skillDisplayPath(path: string, sessionId: string): string {
	const directory = dirname(path);
	return `${skillDisplayRoot(dirname(directory), sessionId)}/${basename(directory)}/${basename(path)}`;
}

/**
 * The built-in read's argument preparation runs on a detached copy before validation
 * and permission hooks. Only exact files in this session's loaded skill inventory
 * resolve; this is neither a directory mount nor a general path rewrite.
 */
export function prepareSkillReadArguments(args: unknown, sessionId: string, skills: readonly Skill[]): unknown {
	if (typeof args !== "object" || args === null || !("path" in args) || typeof args.path !== "string") return args;
	if (!args.path.startsWith(SCHEME)) return args;
	for (const skill of skills) {
		if (!skill.disableModelInvocation && skillDisplayPath(skill.filePath, sessionId) === args.path) {
			return { ...args, path: skill.filePath };
		}
	}
	throw new Error("Unknown skill location for this session");
}
