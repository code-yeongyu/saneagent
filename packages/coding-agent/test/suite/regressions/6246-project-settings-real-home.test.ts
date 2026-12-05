import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { assertSettingsWriteAllowedInTests, RealAgentDirInTestError } from "../../../src/config.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

// senpi#6246: a settings-manager fixture (`npm:test-pkg`) landed in a real `~/.senpi/settings.json`, the PROJECT
// settings path of a project rooted at the home directory, and broke every later session opened there.

const underTest = { SENPI_TEST_AGENT_DIR_GUARD: "1" };
const scratch: string[] = [];

afterEach(() => {
	vi.unstubAllEnvs();
	for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("settings writes in a guarded senpi test run (senpi#6246)", () => {
	test("refuses a project settings write that resolves into the real account's config dir, and writes nothing", async () => {
		vi.stubEnv("SENPI_TEST_AGENT_DIR_GUARD", "1");
		vi.stubEnv("SENPI_TEST_USE_REAL_AGENT_DIR", "");
		// A project nested in the real account's `.senpi`, under a name no one uses; the fixed code never creates it.
		const projectDir = join(userInfo().homedir, ".senpi", `senpi-6246-${randomUUID()}`);
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-6246-agent-"));
		scratch.push(projectDir, agentDir);
		const manager = SettingsManager.create(projectDir, agentDir);

		manager.setProjectPackages([{ source: "npm:test-pkg" }]);
		await manager.flush();

		expect(existsSync(projectDir)).toBe(false);
		expect(manager.drainErrors().map(({ error }) => error)).toContainEqual(expect.any(RealAgentDirInTestError));
	});

	test("still writes the project settings of a temp project", async () => {
		vi.stubEnv("SENPI_TEST_AGENT_DIR_GUARD", "1");
		const projectDir = mkdtempSync(join(tmpdir(), "senpi-6246-project-"));
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-6246-agent-"));
		scratch.push(projectDir, agentDir);
		const manager = SettingsManager.create(projectDir, agentDir);

		manager.setProjectPackages([{ source: "npm:test-pkg" }]);
		await manager.flush();

		expect(manager.drainErrors()).toEqual([]);
		expect(existsSync(join(projectDir, ".senpi", "settings.json"))).toBe(true);
	});

	test("compares canonical paths: an account home that reads back relative still guards its config dir", () => {
		const home = mkdtempSync(join(tmpdir(), "senpi-6246-home-"));
		scratch.push(home);
		const settingsFile = join(home, ".senpi", "settings.json");

		expect(() => assertSettingsWriteAllowedInTests(settingsFile, underTest, relative(process.cwd(), home))).toThrow(
			RealAgentDirInTestError,
		);
		expect(() =>
			assertSettingsWriteAllowedInTests(join(home, "project", "settings.json"), underTest, home),
		).not.toThrow();
		expect(() => assertSettingsWriteAllowedInTests(settingsFile, {}, home)).not.toThrow();
	});
});
