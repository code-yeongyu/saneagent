import { getAgentDir } from "../config.ts";
import {
	agentsSkillDirs,
	listTrustGatedProjectContent,
	listTrustGatedProjectContentAsync,
} from "./trust-gated-content.ts";
import { runSync } from "./trust-walk.ts";

/**
 * The project `.agents/skills` directories for `cwd`, nearest first, from the same walk the trust check uses
 * (`trust-gated-content.ts`).
 */
export function projectAgentsSkillDirs(cwd: string, stopAt?: string): string[] {
	return runSync(agentsSkillDirs(cwd, stopAt));
}

/**
 * True when `cwd` holds project content that asks for a trust decision (`listTrustGatedProjectContent`): the
 * project settings file the loader reads, from cwd's config folder or the nearest one above it, every other gated
 * entry, and a root `.mcp.json` while `agentDir`'s MCP settings import Claude configs. The user's home and every
 * folder above it are never a project (#2465).
 */
export function hasTrustRequiringProjectResources(cwd: string, agentDir: string = getAgentDir()): boolean {
	return listTrustGatedProjectContent(cwd, agentDir).length > 0;
}

/** `hasTrustRequiringProjectResources` without blocking: the same walk, answered through `node:fs/promises`. */
export async function hasTrustRequiringProjectResourcesAsync(
	cwd: string,
	agentDir: string = getAgentDir(),
): Promise<boolean> {
	return (await listTrustGatedProjectContentAsync(cwd, agentDir)).length > 0;
}
