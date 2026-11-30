import type { Skill } from "./skills.ts";

/**
 * The allow-list after one more extension returned `next` from `resources_discover`: each list can only narrow the
 * set, so the result is the intersection with what was there (`next` itself when nothing was).
 */
export function narrowSkillAllowList(
	current: readonly string[] | undefined,
	next: readonly string[],
): readonly string[] {
	return current === undefined ? [...new Set(next)] : current.filter((name) => next.includes(name));
}

/** The skills an allow-list admits, by name, whatever their source; every skill when no list is set. */
export function allowedSkills(skills: readonly Skill[], allowList: readonly string[] | undefined): Skill[] {
	return allowList === undefined ? [...skills] : skills.filter((skill) => allowList.includes(skill.name));
}
