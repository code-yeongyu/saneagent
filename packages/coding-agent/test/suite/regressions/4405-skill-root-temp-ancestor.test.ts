import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSkillReadPath } from "../../../src/core/tools/renderers/skill-read-path.ts";

// senpi#4405: the skill-root walk must not adopt a SKILL.md that sits at or above the OS temp root when the
// read file lives inside the temp tree; it stops at the temp root as it already stopped at the home.
describe("getSkillReadPath never adopts the OS temp root or an ancestor of it (senpi#4405)", () => {
	const created: string[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	// os.tmpdir() reads TMPDIR on POSIX and TEMP/TMP on Windows, so all three move the temp root.
	function useTempRoot(tempRoot: string): void {
		for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, tempRoot);
	}

	function tempTreeFile(prefix: string, skillAt: "above" | "temp-root"): { tempRoot: string; file: string } {
		const strayRoot = mkdtempSync(join(tmpdir(), prefix));
		created.push(strayRoot);
		const tempRoot = join(strayRoot, "job-tmp");
		const work = join(tempRoot, "work");
		mkdirSync(work, { recursive: true });
		writeFileSync(join(skillAt === "above" ? strayRoot : tempRoot, "SKILL.md"), "# stray\n");
		const file = join(work, "sample.ts");
		writeFileSync(file, "export const answer = 42;\n");
		return { tempRoot, file };
	}

	it("returns undefined for a temp-tree file when a stray SKILL.md sits above the temp root", () => {
		const { tempRoot, file } = tempTreeFile("senpi-4405-stray-", "above");
		useTempRoot(tempRoot);
		expect(getSkillReadPath(file, process.cwd())).toBeUndefined();
	});

	it("returns undefined for a temp-tree file when a stray SKILL.md sits directly in the temp root", () => {
		const { tempRoot, file } = tempTreeFile("senpi-4405-root-", "temp-root");
		useTempRoot(tempRoot);
		expect(getSkillReadPath(file, process.cwd())).toBeUndefined();
	});

	it("does not reuse a skill root found under an earlier temp root", () => {
		const { tempRoot, file } = tempTreeFile("senpi-4405-moved-", "above");
		expect(getSkillReadPath(file, process.cwd())).toMatch(/^senpi-4405-moved-[^/]+\/job-tmp\/work\/sample\.ts$/);
		useTempRoot(tempRoot);
		expect(getSkillReadPath(file, process.cwd())).toBeUndefined();
	});

	it("still labels a file inside a genuine skill directory under the temp root", () => {
		const tempTree = mkdtempSync(join(tmpdir(), "senpi-4405-skill-"));
		created.push(tempTree);
		const skillRoot = join(tempTree, "my-skill");
		mkdirSync(skillRoot);
		writeFileSync(join(skillRoot, "SKILL.md"), "# real skill\n");
		const file = join(skillRoot, "guide.md");
		writeFileSync(file, "content\n");

		expect(getSkillReadPath(file, process.cwd())).toBe("my-skill/guide.md");
	});
});
