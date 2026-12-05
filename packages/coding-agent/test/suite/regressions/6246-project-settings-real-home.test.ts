import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type * as NodeOs from "node:os";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { assertSettingsWriteAllowedInTests, RealAgentDirInTestError } from "../../../src/config.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

// senpi#6246: a settings-manager fixture (`npm:test-pkg`) landed in a real `~/.senpi/settings.json`, the PROJECT
// settings path of a project rooted at the home directory, and broke every later session opened there. The account
// home is faked here (the guard reads it from the account database, like the config walk), so even a pre-fix run
// writes into a temp dir and never into the real home.
const fakeAccount = vi.hoisted(() => ({
	// `node:os` is mocked below, so the temp base comes from the environment: TMPDIR on POSIX, TEMP or TMP on Windows.
	home: `${process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP ?? "/tmp"}/senpi-6246-home-${process.pid}-${Math.random().toString(36).slice(2)}`,
}));

async function withFakeAccountHome(original: () => Promise<typeof NodeOs>) {
	const actual = await original();
	return { ...actual, userInfo: () => ({ ...actual.userInfo(), homedir: fakeAccount.home }) };
}
vi.mock("node:os", withFakeAccountHome);
vi.mock("os", withFakeAccountHome);

describe("project settings writes in a guarded senpi test run (senpi#6246)", () => {
	const agentDirs: string[] = [];

	beforeAll(() => {
		mkdirSync(fakeAccount.home, { recursive: true });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		for (const dir of agentDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	afterAll(() => {
		rmSync(fakeAccount.home, { recursive: true, force: true });
	});

	function managerFor(projectDir: string): SettingsManager {
		const agentDir = mkdtempSync(join(tmpdir(), "senpi-6246-agent-"));
		agentDirs.push(agentDir);
		return SettingsManager.create(projectDir, agentDir);
	}

	test("refuses a project settings write that resolves into the account home's config dir", async () => {
		vi.stubEnv("SENPI_TEST_AGENT_DIR_GUARD", "1");
		vi.stubEnv("SENPI_TEST_USE_REAL_AGENT_DIR", "");
		const manager = managerFor(fakeAccount.home);

		manager.setProjectPackages([{ source: "npm:test-pkg" }]);
		await manager.flush();

		expect(existsSync(join(fakeAccount.home, ".senpi", "settings.json"))).toBe(false);
		expect(manager.drainErrors().map(({ error }) => error)).toContainEqual(expect.any(RealAgentDirInTestError));
	});

	test("refuses a write into the account home's config dir even when the account home reads back relative", () => {
		vi.stubEnv("SENPI_TEST_AGENT_DIR_GUARD", "1");
		vi.stubEnv("SENPI_TEST_USE_REAL_AGENT_DIR", "");
		const absoluteHome = fakeAccount.home;
		fakeAccount.home = relative(process.cwd(), absoluteHome);
		try {
			expect(() => assertSettingsWriteAllowedInTests(join(absoluteHome, ".senpi", "settings.json"))).toThrow(
				RealAgentDirInTestError,
			);
		} finally {
			fakeAccount.home = absoluteHome;
		}
	});

	test("still writes the project settings of a temp project", async () => {
		vi.stubEnv("SENPI_TEST_AGENT_DIR_GUARD", "1");
		const projectDir = mkdtempSync(join(tmpdir(), "senpi-6246-project-"));
		agentDirs.push(projectDir);
		const manager = managerFor(projectDir);

		manager.setProjectPackages([{ source: "npm:test-pkg" }]);
		await manager.flush();

		expect(manager.drainErrors()).toEqual([]);
		expect(existsSync(join(projectDir, ".senpi", "settings.json"))).toBe(true);
	});
});
