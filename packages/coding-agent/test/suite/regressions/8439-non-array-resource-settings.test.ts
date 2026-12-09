import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DefaultPackageManager } from "../../../src/core/package-manager.ts";
import { getSettingsPath, SettingsManager } from "../../../src/core/settings-manager.ts";

// senpi#8439: a resource list setting is a list of paths, but an object (a hook configuration keyed by event name)
// went unchecked into the resolver and crashed startup with `TypeError: {} is not iterable`.
const RESOURCE_KEYS = ["extensions", "skills", "prompts", "themes", "hooks"] as const;

describe("issue #8439 non-array resource list settings", () => {
	let root = "";
	let agentDir = "";
	let projectDir = "";

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "senpi-8439-"));
		agentDir = join(root, "agent");
		projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function writeSettings(scope: "global" | "project", settings: unknown): string {
		const path = getSettingsPath(projectDir, agentDir, scope);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(settings));
		return path;
	}

	function start(projectTrusted: boolean) {
		const settingsManager = SettingsManager.create(projectDir, agentDir, { projectTrusted });
		const packageManager = new DefaultPackageManager({ cwd: projectDir, agentDir, settingsManager });
		return { settingsManager, packageManager };
	}

	const hookConfig = { PreToolUse: [{ matcher: "bash", hooks: [{ type: "command", command: "echo pre" }] }] };
	// The legacy `skills` object form is migrated to its `customDirectories` list, so that list carries the bad shape.
	const invalidValue = (key: (typeof RESOURCE_KEYS)[number]) =>
		key === "skills" ? { customDirectories: [hookConfig] } : hookConfig;
	const invalidShape = (key: (typeof RESOURCE_KEYS)[number]) =>
		key === "skills" ? "an array with a non-string item (object)" : "object";

	for (const scope of ["project", "global"] as const) {
		for (const key of RESOURCE_KEYS) {
			it(`ignores an object-valued ${key} in ${scope} settings with one diagnostic naming the file`, async () => {
				const path = writeSettings(scope, { [key]: invalidValue(key), defaultThinkingLevel: "high" });
				const { settingsManager, packageManager } = start(true);

				await expect(packageManager.resolve()).resolves.toBeDefined();

				const errors = settingsManager.drainErrors();
				expect(errors.map((entry) => ({ scope: entry.scope, message: entry.error.message }))).toEqual([
					{
						scope,
						message: `"${key}" in ${path} must be an array of path strings, got ${invalidShape(key)}; the setting is ignored`,
					},
				]);
				const scoped =
					scope === "global" ? settingsManager.getGlobalSettings() : settingsManager.getProjectSettings();
				expect(scoped[key]).toBeUndefined();
				expect(scoped.defaultThinkingLevel).toBe("high");
			});
		}
	}

	it("diagnoses invalid global settings without project approval", async () => {
		const path = writeSettings("global", { hooks: hookConfig });
		const { settingsManager, packageManager } = start(false);

		await expect(packageManager.resolve()).resolves.toBeDefined();
		expect(settingsManager.drainErrors().map((entry) => entry.error.message)).toEqual([
			`"hooks" in ${path} must be an array of path strings, got object; the setting is ignored`,
		]);
	});

	it("neither loads nor diagnoses an ignored project file", async () => {
		writeSettings("project", { hooks: hookConfig });
		const { settingsManager, packageManager } = start(false);

		await expect(packageManager.resolve()).resolves.toBeDefined();
		expect(settingsManager.drainErrors()).toEqual([]);
	});

	it("diagnoses an invalid project list once the project is trusted later", async () => {
		const path = writeSettings("project", { hooks: hookConfig });
		const { settingsManager, packageManager } = start(false);
		expect(settingsManager.drainErrors()).toEqual([]);

		settingsManager.setProjectTrusted(true);

		await expect(packageManager.resolve()).resolves.toBeDefined();
		expect(settingsManager.drainErrors().map((entry) => entry.error.message)).toEqual([
			`"hooks" in ${path} must be an array of path strings, got object; the setting is ignored`,
		]);
	});

	it("rejects a string, a number and a mixed array as a whole while keeping valid siblings", async () => {
		mkdirSync(join(projectDir, ".senpi", "prompts"), { recursive: true });
		writeFileSync(join(projectDir, ".senpi", "prompts", "kept.md"), "# kept\n");
		const path = writeSettings("project", {
			hooks: "hooks/pre.json",
			themes: 3,
			skills: ["./skills", 7],
			prompts: ["prompts/kept.md"],
		});
		const { settingsManager, packageManager } = start(true);

		const resolved = await packageManager.resolve();

		expect(settingsManager.drainErrors().map((entry) => entry.error.message)).toEqual([
			`"skills" in ${path} must be an array of path strings, got an array with a non-string item (number); the setting is ignored`,
			`"themes" in ${path} must be an array of path strings, got number; the setting is ignored`,
			`"hooks" in ${path} must be an array of path strings, got string; the setting is ignored`,
		]);
		expect(settingsManager.getProjectSettings().prompts).toEqual(["prompts/kept.md"]);
		expect(resolved.prompts.some((prompt) => prompt.path.endsWith("kept.md") && prompt.enabled)).toBe(true);
	});

	it("still resolves array-valued hooks from both scopes", async () => {
		mkdirSync(join(agentDir, "custom-hooks"), { recursive: true });
		writeFileSync(join(agentDir, "custom-hooks", "global.json"), "{}");
		mkdirSync(join(projectDir, ".senpi", "custom-hooks"), { recursive: true });
		writeFileSync(join(projectDir, ".senpi", "custom-hooks", "project.json"), "{}");
		writeSettings("global", { hooks: ["custom-hooks/global.json"] });
		writeSettings("project", { hooks: ["custom-hooks/project.json"] });
		const { settingsManager, packageManager } = start(true);

		const resolved = await packageManager.resolve();

		expect(settingsManager.drainErrors()).toEqual([]);
		const enabled = resolved.hooks.filter((hook) => hook.enabled).map((hook) => hook.path);
		expect(enabled.some((path) => path.endsWith("global.json"))).toBe(true);
		expect(enabled.some((path) => path.endsWith("project.json"))).toBe(true);
	});

	it("diagnoses an invalid list that appears on reload", async () => {
		writeSettings("global", {});
		const { settingsManager, packageManager } = start(true);
		expect(settingsManager.drainErrors()).toEqual([]);

		const path = writeSettings("global", { extensions: { mcp: true } });
		await settingsManager.reload();

		await expect(packageManager.resolve()).resolves.toBeDefined();
		expect(settingsManager.drainErrors().map((entry) => entry.error.message)).toEqual([
			`"extensions" in ${path} must be an array of path strings, got object; the setting is ignored`,
		]);
	});
});
