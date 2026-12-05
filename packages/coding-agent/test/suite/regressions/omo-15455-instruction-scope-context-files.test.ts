import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

// omo#15455: `contextFiles.agentDirOnly` / `<PREFIX>_CONTEXT_FILES_AGENT_DIR_ONLY` keeps the home directory's
// instruction file out of a session run from its own agent directory, and `contextFiles.stopAt` /
// `<PREFIX>_CONTEXT_FILES_STOP_AT` is an inclusive boundary for the ancestor walk. Both are read from the
// environment and the user's own settings only, through the real settings and resource-loader wiring. Guards
// the public settings and environment contract and the unchanged default.
const roots: string[] = [];

interface Tree {
	readonly root: string;
	readonly home: string;
	readonly agentDir: string;
	readonly mid: string;
	readonly cwd: string;
	readonly outside: string;
}

function tree(): Tree {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "senpi-omo15455-")));
	roots.push(root);
	const home = join(root, "home");
	const agentDir = join(root, "dori", "agent");
	const mid = join(home, "apps");
	const cwd = join(mid, "workspace");
	const outside = join(root, "outside", "workspace");
	for (const dir of [agentDir, cwd, outside]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(home, "AGENTS.md"), "MARKER_HOME");
	writeFileSync(join(agentDir, "AGENTS.md"), "MARKER_AGENT");
	writeFileSync(join(mid, "AGENTS.md"), "MARKER_MID");
	writeFileSync(join(cwd, "AGENTS.md"), "MARKER_CWD");
	writeFileSync(join(root, "outside", "AGENTS.md"), "MARKER_OUTSIDE_PARENT");
	writeFileSync(join(outside, "AGENTS.md"), "MARKER_OUTSIDE");
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	return { root, home, agentDir, mid, cwd, outside };
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

/** Loaded files inside the fixture tree, in prompt order, as `scope:path` relative to the tree root. */
async function loaded(t: Tree, cwd: string): Promise<string[]> {
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: t.agentDir,
		settingsManager: SettingsManager.create(cwd, t.agentDir),
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noPromptTemplates: true,
	});
	await loader.reload();
	return loader
		.getAgentsFiles()
		.agentsFiles.filter((file) => file.path.startsWith(`${t.root}/`) || file.path.startsWith(`${t.root}\\`))
		.map((file) => `${file.scope ?? "project"}:${file.path.slice(t.root.length + 1).replaceAll("\\", "/")}`);
}

describe("omo#15455: instruction scope for context files", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		while (roots.length > 0) rmSync(roots.pop() ?? "", { recursive: true, force: true });
	});

	it("loads today's list, in today's order, with neither setting", async () => {
		const t = tree();

		expect(await loaded(t, t.cwd)).toEqual([
			"user:dori/agent/AGENTS.md",
			"user:home/AGENTS.md",
			"project:home/apps/AGENTS.md",
			"project:home/apps/workspace/AGENTS.md",
		]);
		expect(await loaded(t, t.outside)).toEqual([
			"user:dori/agent/AGENTS.md",
			"project:outside/AGENTS.md",
			"project:outside/workspace/AGENTS.md",
		]);
	});

	it("keeps the home directory's file out with agentDirOnly in the agent dir's settings", async () => {
		const t = tree();
		writeJson(join(t.agentDir, "settings.json"), { contextFiles: { agentDirOnly: true } });

		expect(await loaded(t, t.cwd)).toEqual([
			"user:dori/agent/AGENTS.md",
			"project:home/apps/AGENTS.md",
			"project:home/apps/workspace/AGENTS.md",
		]);
	});

	it("still walks to the root outside the home tree with agentDirOnly alone (documented: set stopAt to bound it)", async () => {
		const t = tree();
		writeJson(join(t.agentDir, "settings.json"), { contextFiles: { agentDirOnly: true } });

		expect(await loaded(t, t.outside)).toEqual([
			"user:dori/agent/AGENTS.md",
			"project:outside/AGENTS.md",
			"project:outside/workspace/AGENTS.md",
		]);
	});

	it("reads stopAt inclusively: the boundary's own file loads, nothing above it", async () => {
		const t = tree();
		writeJson(join(t.agentDir, "settings.json"), { contextFiles: { stopAt: t.mid } });

		expect(await loaded(t, t.cwd)).toEqual([
			"user:dori/agent/AGENTS.md",
			"project:home/apps/AGENTS.md",
			"project:home/apps/workspace/AGENTS.md",
		]);
		expect(await loaded(t, t.outside), "a walk that starts outside the boundary is unaffected").toEqual([
			"user:dori/agent/AGENTS.md",
			"project:outside/AGENTS.md",
			"project:outside/workspace/AGENTS.md",
		]);
	});

	it("resolves a relative stopAt against the agent dir", async () => {
		const t = tree();
		writeJson(join(t.agentDir, "settings.json"), { contextFiles: { stopAt: "../../home/apps/workspace" } });

		expect(await loaded(t, t.cwd)).toEqual(["user:dori/agent/AGENTS.md", "project:home/apps/workspace/AGENTS.md"]);
	});

	it("takes both settings from the environment, which wins over settings when set", async () => {
		const t = tree();
		writeJson(join(t.agentDir, "settings.json"), { contextFiles: { agentDirOnly: true } });

		vi.stubEnv("SENPI_CONTEXT_FILES_AGENT_DIR_ONLY", "0");
		expect(await loaded(t, t.cwd)).toContain("user:home/AGENTS.md");

		vi.stubEnv("SENPI_CONTEXT_FILES_AGENT_DIR_ONLY", "not-a-flag");
		expect(await loaded(t, t.cwd), "an unrecognised value falls back to settings").not.toContain(
			"user:home/AGENTS.md",
		);

		writeJson(join(t.agentDir, "settings.json"), {});
		vi.stubEnv("SENPI_CONTEXT_FILES_AGENT_DIR_ONLY", "1");
		vi.stubEnv("SENPI_CONTEXT_FILES_STOP_AT", t.cwd);
		expect(await loaded(t, t.cwd)).toEqual(["user:dori/agent/AGENTS.md", "project:home/apps/workspace/AGENTS.md"]);
	});

	it("ignores both settings in a project's settings file", async () => {
		const t = tree();
		writeJson(join(t.cwd, ".senpi", "settings.json"), { contextFiles: { agentDirOnly: true, stopAt: t.cwd } });

		expect(await loaded(t, t.cwd)).toEqual([
			"user:dori/agent/AGENTS.md",
			"user:home/AGENTS.md",
			"project:home/apps/AGENTS.md",
			"project:home/apps/workspace/AGENTS.md",
		]);
	});
});
