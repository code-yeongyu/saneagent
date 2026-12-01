import { Wildcard } from "./wildcard.ts";

const currentNameByLegacy = new Map<string, string>();

/**
 * Record tools that were renamed (`legacy -> current`). A stored grant or configured rule written
 * for the exact legacy name then decides the tool under its current name; wildcard rules match as
 * written. Registered by the MCP extension when it names its tools (D-42).
 */
export function registerToolNameAliases(aliases: ReadonlyMap<string, string>): void {
	for (const [legacy, current] of aliases) currentNameByLegacy.set(legacy, current);
}

/** Whether a rule's permission covers `permission`: by wildcard, or as the exact legacy name of it. */
export function rulePermissionMatches(permission: string, rulePermission: string): boolean {
	return Wildcard.match(permission, rulePermission) || currentNameByLegacy.get(rulePermission) === permission;
}
