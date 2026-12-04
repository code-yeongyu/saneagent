import { describe, expect, it } from "vitest";
import { formatSkillsForPrompt, type Skill } from "../../../src/core/skills.ts";

// On Windows a skill's filePath uses backslashes; the catalog must still share one root per directory.
function windowsSkill(name: string, root: string): Skill {
	return {
		name,
		description: `${name} description.`,
		filePath: `${root}\\${name}\\SKILL.md`,
		baseDir: `${root}\\${name}`,
	} as Skill;
}

const ROOT = "C:\\Users\\u\\.agents\\skills";

describe("skills catalog with Windows paths", () => {
	it("declares the root once and renders each location relative to it", () => {
		const result = formatSkillsForPrompt([windowsSkill("alpha", ROOT), windowsSkill("beta", ROOT)]);

		expect(result).toContain("<r0>C:/Users/u/.agents/skills</r0>");
		expect(result).not.toContain("<r0></r0>");
		expect(result).toContain("<location>r0/alpha/SKILL.md</location>");
		expect(result).toContain("<location>r0/beta/SKILL.md</location>");
	});

	it("uses the bare root alias in compact one-line entries", () => {
		const skills = Array.from({ length: 101 }, (_, i) => windowsSkill(`s${i}`, ROOT));

		const result = formatSkillsForPrompt(skills);

		expect(result).toContain("<r0>C:/Users/u/.agents/skills</r0>");
		expect(result).toContain("- s0 [r0]: s0 description.");
		expect(result).not.toContain("SKILL.md]");
	});
});
