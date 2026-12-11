import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR, getAgentDir, resolveAgentDir } from "../src/config.ts";
import { FileSettingsStorage, getSettingsPath, SettingsManager } from "../src/core/settings-manager.ts";
import { findNearestParentConfigDir, MAX_PARENT_CONFIG_SEARCH_DEPTH } from "../src/nearest-parent-config.ts";

const tempDirs: string[] = [];
const originalAgentDir = process.env[ENV_AGENT_DIR];
const originalCwd = process.cwd();

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "senpi-nearest-parent-"));
	tempDirs.push(dir);
	return dir;
}

function createAgentDir(root: string): string {
	const agentDir = join(root, CONFIG_DIR_NAME, "agent");
	mkdirSync(agentDir, { recursive: true });
	return agentDir;
}

afterEach(() => {
	process.chdir(originalCwd);
	if (originalAgentDir === undefined) {
		delete process.env[ENV_AGENT_DIR];
	} else {
		process.env[ENV_AGENT_DIR] = originalAgentDir;
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("nearest parent config discovery", () => {
	it("lets SENPI_CODING_AGENT_DIR win over a nearer project agent directory", () => {
		const root = createTempDir();
		const project = join(root, "project");
		const cwd = join(project, "src", "feature");
		const override = join(root, "override");
		createAgentDir(project);
		mkdirSync(cwd, { recursive: true });
		process.env[ENV_AGENT_DIR] = override;
		process.chdir(cwd);

		expect(getAgentDir()).toBe(override);
		expect(resolveAgentDir(cwd, join(root, "home"), override)).toBe(override);
	});

	it("finds a project agent directory from several levels below its root", () => {
		const root = createTempDir();
		const home = join(root, "home");
		const project = join(root, "project");
		const cwd = join(project, "src", "feature", "nested");
		const agentDir = createAgentDir(project);
		mkdirSync(cwd, { recursive: true });

		expect(resolveAgentDir(cwd, home)).toBe(agentDir);
	});

	it("uses the nearest nested project agent directory", () => {
		const root = createTempDir();
		const home = join(root, "home");
		const outerProject = join(root, "outer");
		const innerProject = join(outerProject, "packages", "inner");
		const cwd = join(innerProject, "src", "feature");
		createAgentDir(outerProject);
		const innerAgentDir = createAgentDir(innerProject);
		mkdirSync(cwd, { recursive: true });

		expect(resolveAgentDir(cwd, home)).toBe(innerAgentDir);
	});

	it("falls back to the home agent directory without treating home as a project", () => {
		const root = createTempDir();
		const home = join(root, "home");
		const cwd = join(home, "project", "src");
		const homeAgentDir = createAgentDir(home);
		mkdirSync(cwd, { recursive: true });

		expect(findNearestParentConfigDir(cwd, home, CONFIG_DIR_NAME, "agent")).toBeUndefined();
		expect(resolveAgentDir(cwd, home)).toBe(homeAgentDir);
	});

	it("refuses symlinked project config directories", () => {
		const root = createTempDir();
		const home = join(root, "home");
		// The project sits inside the fake home, so the climb ends there and never reaches an agent
		// directory above it: a decoy one at the temp root, or the real ~/.senpi when the temp dir is
		// under the user's home (senpi#3482).
		const project = join(home, "project");
		createAgentDir(root);
		const cwd = join(project, "src");
		const linkedConfigSource = join(root, "linked-config");
		const homeAgentDir = createAgentDir(home);
		createAgentDir(linkedConfigSource);
		mkdirSync(cwd, { recursive: true });
		symlinkSync(join(linkedConfigSource, CONFIG_DIR_NAME), join(project, CONFIG_DIR_NAME), "dir");

		expect(resolveAgentDir(cwd, home)).toBe(homeAgentDir);
	});

	it("stops at the account home when HOME is redirected away from it", () => {
		const fakeHome = createTempDir();
		// Resolution starting inside the real account home with $HOME pointed elsewhere must
		// not adopt the real account's config directory as project config (#6459). Using the
		// account home itself as the starting cwd keeps the fixture inside tmpdir: nothing is
		// ever created under the real home.
		expect(resolveAgentDir(homedir(), fakeHome)).toBe(join(fakeHome, CONFIG_DIR_NAME, "agent"));
	});

	it("stops before exceeding the parent walk depth limit", () => {
		const root = createTempDir();
		const project = join(root, "project");
		let cwd = project;
		for (let depth = 0; depth <= MAX_PARENT_CONFIG_SEARCH_DEPTH; depth += 1) {
			cwd = join(cwd, `level-${depth}`);
		}
		createAgentDir(project);
		mkdirSync(cwd, { recursive: true });

		expect(findNearestParentConfigDir(cwd, join(root, "home"), CONFIG_DIR_NAME, "agent")).toBeUndefined();
	});
});

describe("project settings discovery", () => {
	it("loads nearest project settings from a deep subdirectory", () => {
		const root = createTempDir();
		const agentDir = join(root, "agent");
		const project = join(root, "project");
		const cwd = join(project, "src", "feature", "nested");
		const home = join(root, "home");
		const projectSettingsPath = join(project, CONFIG_DIR_NAME, "settings.json");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
		writeFileSync(projectSettingsPath, JSON.stringify({ theme: "project" }));

		expect(getSettingsPath(cwd, agentDir, "project", home)).toBe(projectSettingsPath);
		expect(SettingsManager.create(cwd, agentDir, { projectTrusted: true }).getTheme()).toBe("project");
	});

	it("writes project settings to the nearest config within the fixture", async () => {
		const root = createTempDir();
		const home = join(root, "home");
		const project = join(root, "project");
		const cwd = join(project, "src", "feature");
		const agentDir = join(root, "agent");
		const outerSettingsPath = join(root, CONFIG_DIR_NAME, "settings.json");
		const projectSettingsPath = join(project, CONFIG_DIR_NAME, "settings.json");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(root, CONFIG_DIR_NAME), { recursive: true });
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		const manager = SettingsManager.fromStorage(new FileSettingsStorage(cwd, agentDir, home), {
			projectTrusted: true,
		});

		manager.setProjectPackages([{ source: "npm:test-pkg" }]);
		await manager.flush();

		expect(readFileSync(projectSettingsPath, "utf-8")).toContain('"source": "npm:test-pkg"');
		expect(existsSync(outerSettingsPath)).toBe(false);
	});

	it("keeps the cwd settings path when no project config exists", () => {
		const root = createTempDir();
		const home = join(root, "home");
		const cwd = join(home, "cwd");
		mkdirSync(join(home, CONFIG_DIR_NAME), { recursive: true });
		mkdirSync(cwd, { recursive: true });

		expect(getSettingsPath(cwd, join(root, "agent"), "project", home)).toBe(
			join(cwd, CONFIG_DIR_NAME, "settings.json"),
		);
	});
});
