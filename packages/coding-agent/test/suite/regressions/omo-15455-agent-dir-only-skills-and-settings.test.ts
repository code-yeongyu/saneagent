import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { getSettingsPath, SettingsManager } from "../../../src/core/settings-manager.ts";

// omo#15455 / senpi#7664: under `contextFiles.agentDirOnly` the user's own `~/.agents/skills` stays out of a
// session run from its own agent directory, while the agent dir's skills and the project's stay; `stopAt` bounds
// the ancestor `.agents/skills` walk and the project-settings walk like every other upward walk. Guards the
// public settings contract through the real loader and settings wiring.
const roots: string[] = [];

interface Tree {
	readonly home: string;
	readonly agentDir: string;
	readonly outer: string;
	readonly cwd: string;
}

function tree(): Tree {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "senpi-omo15455-skills-")));
	roots.push(root);
	const home = join(root, "home");
	const agentDir = join(root, "dori", "agent");
	const outer = join(home, "apps");
	const cwd = join(outer, "workspace");
	mkdirSync(cwd, { recursive: true });
	skill(join(home, ".agents", "skills"), "home-skill");
	skill(join(agentDir, "skills"), "agent-skill");
	skill(join(outer, ".agents", "skills"), "outer-skill");
	skill(join(cwd, ".agents", "skills"), "workspace-skill");
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	return { home, agentDir, outer, cwd };
}

function skill(root: string, name: string): void {
	const file = join(root, name, "SKILL.md");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `---\nname: ${name}\ndescription: ${name} description.\n---\nbody\n`);
}

function settings(agentDir: string, contextFiles: Record<string, unknown>): void {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ contextFiles }));
}

async function skillNames(t: Tree): Promise<string[]> {
	const settingsManager = SettingsManager.create(t.cwd, t.agentDir, { projectTrusted: true });
	const loader = new DefaultResourceLoader({
		cwd: t.cwd,
		agentDir: t.agentDir,
		settingsManager,
		noExtensions: true,
		noThemes: true,
		noPromptTemplates: true,
		noContextFiles: true,
	});
	await loader.reload();
	return loader
		.getSkills()
		.skills.map((loaded) => loaded.name)
		.sort();
}

describe("omo#15455: skills and project settings under the instruction scope", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		while (roots.length > 0) rmSync(roots.pop() ?? "", { recursive: true, force: true });
	});

	it("loads every root by default", async () => {
		const t = tree();

		expect(await skillNames(t)).toEqual(["agent-skill", "home-skill", "outer-skill", "workspace-skill"]);
	});

	it("keeps ~/.agents/skills out with agentDirOnly, from settings and from the environment", async () => {
		const t = tree();
		settings(t.agentDir, { agentDirOnly: true });

		expect(await skillNames(t)).toEqual(["agent-skill", "outer-skill", "workspace-skill"]);

		settings(t.agentDir, {});
		vi.stubEnv("SENPI_CONTEXT_FILES_AGENT_DIR_ONLY", "1");
		expect(await skillNames(t)).toEqual(["agent-skill", "outer-skill", "workspace-skill"]);
	});

	it("stops the ancestor .agents/skills walk at stopAt, inclusive", async () => {
		const t = tree();
		settings(t.agentDir, { stopAt: t.cwd });

		expect(await skillNames(t)).toEqual(["agent-skill", "home-skill", "workspace-skill"]);
	});

	it("stops the project-settings walk at stopAt, inclusive, from settings and from the environment", () => {
		const t = tree();
		mkdirSync(join(t.outer, ".senpi"), { recursive: true });
		writeFileSync(join(t.outer, ".senpi", "settings.json"), JSON.stringify({ defaultModel: "outer-model" }));
		const projectModel = () =>
			SettingsManager.create(t.cwd, t.agentDir, { projectTrusted: true }).getProjectSettings().defaultModel;

		expect(projectModel()).toBe("outer-model");

		settings(t.agentDir, { stopAt: t.outer });
		expect(projectModel()).toBe("outer-model");

		settings(t.agentDir, { stopAt: t.cwd });
		expect(projectModel()).toBeUndefined();

		settings(t.agentDir, {});
		vi.stubEnv("SENPI_CONTEXT_FILES_STOP_AT", t.cwd);
		expect(projectModel()).toBeUndefined();
		expect(getSettingsPath(t.cwd, t.agentDir, "project", t.home)).toBe(join(t.cwd, ".senpi", "settings.json"));
	});
});
