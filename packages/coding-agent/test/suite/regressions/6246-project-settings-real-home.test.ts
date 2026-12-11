import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	assertAgentDirAllowedInTests,
	assertSettingsWriteAllowedInTests,
	RealAgentDirInTestError,
} from "../../../src/config.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { AGENT_DIR_GUARD_PATH_FORMS_KEY } from "../../../src/utils/paths.ts";

// senpi#6246: a settings-manager fixture (`npm:test-pkg`) landed in a real `~/.senpi/settings.json`, the PROJECT
// settings path of a project rooted at the home directory, and broke every later session opened there.

const underTest = { SENPI_TEST_AGENT_DIR_GUARD: "1" };
const scratch: string[] = [];
const caseInsensitive = process.platform === "win32" || process.platform === "darwin";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratch.push(dir);
	return dir;
}

/** A directory link that needs no elevation on Windows (a junction) and is a symlink elsewhere. */
function linkDir(target: string, path: string): void {
	symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

const refusedIn = (home: string) => (path: string) => () =>
	assertSettingsWriteAllowedInTests(path, underTest, () => home);

describe("settings writes in a guarded senpi test run (senpi#6246)", () => {
	test("refuses a project settings write into the real account's config dir, says so on stderr, and writes nothing", async () => {
		vi.stubEnv("SENPI_TEST_AGENT_DIR_GUARD", "1");
		vi.stubEnv("SENPI_TEST_USE_REAL_AGENT_DIR", "");
		// A project nested in the real account's `.senpi`, under a name no one uses; the guard never lets it be created.
		const projectDir = join(userInfo().homedir, ".senpi", `senpi-6246-${randomUUID()}`);
		const settingsPath = join(projectDir, ".senpi", "settings.json");
		scratch.push(projectDir);
		const stderr: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			stderr.push(String(chunk));
			return true;
		});
		// The guard itself must refuse first; if it does not, the test stops here before anything can write.
		expect(() => assertSettingsWriteAllowedInTests(settingsPath)).toThrow(RealAgentDirInTestError);
		expect(stderr.join("")).toContain(`refused the real settings file ${settingsPath}`);

		const manager = SettingsManager.create(projectDir, tempDir("senpi-6246-agent-"));
		manager.setProjectPackages([{ source: "npm:test-pkg" }]);
		await manager.flush();

		expect(existsSync(projectDir)).toBe(false);
		expect(manager.drainErrors().map(({ error }) => error)).toContainEqual(expect.any(RealAgentDirInTestError));
	});

	test("still writes the project settings of a temp project", async () => {
		vi.stubEnv("SENPI_TEST_AGENT_DIR_GUARD", "1");
		const projectDir = tempDir("senpi-6246-project-");
		const manager = SettingsManager.create(projectDir, tempDir("senpi-6246-agent-"));

		manager.setProjectPackages([{ source: "npm:test-pkg" }]);
		await manager.flush();

		expect(manager.drainErrors()).toEqual([]);
		expect(existsSync(join(projectDir, ".senpi", "settings.json"))).toBe(true);
	});
});

describe("the guard compares canonical paths (senpi#6246 review)", () => {
	test("an account home that reads back relative still guards its config dir", () => {
		const home = tempDir("senpi-6246-home-");
		const refused = refusedIn(relative(process.cwd(), home));
		expect(refused(join(home, ".senpi", "settings.json"))).toThrow(RealAgentDirInTestError);
		expect(refusedIn(home)(join(home, "project", "settings.json"))).not.toThrow();
	});

	test("a symlinked home guards the real directory, and the real home guards paths through the link", () => {
		const realHome = tempDir("senpi-6246-real-home-");
		const linkedHome = join(tempDir("senpi-6246-links-"), "home");
		linkDir(realHome, linkedHome);
		expect(refusedIn(linkedHome)(join(realHome, ".senpi", "settings.json"))).toThrow(RealAgentDirInTestError);
		expect(refusedIn(realHome)(join(linkedHome, ".senpi", "settings.json"))).toThrow(RealAgentDirInTestError);
	});

	test("a link elsewhere that points into the config dir is refused", () => {
		const home = tempDir("senpi-6246-home-");
		mkdirSync(join(home, ".senpi"));
		const link = join(tempDir("senpi-6246-links-"), "innocent");
		linkDir(join(home, ".senpi"), link);
		expect(refusedIn(home)(join(link, "settings.json"))).toThrow(RealAgentDirInTestError);
	});

	test("a target that does not exist yet under the config dir is refused", () => {
		const home = tempDir("senpi-6246-home-");
		expect(refusedIn(home)(join(home, ".senpi", "not", "yet", "settings.json"))).toThrow(RealAgentDirInTestError);
	});

	test.runIf(caseInsensitive)("a case variant of the config dir is refused on a case-insensitive file system", () => {
		const home = tempDir("senpi-6246-home-");
		expect(refusedIn(home)(join(home.toUpperCase(), ".SENPI", "settings.json"))).toThrow(RealAgentDirInTestError);
	});
});

describe("the account-home lookup runs only inside a guarded run (senpi#6246 review)", () => {
	test("unguarded and opted-out calls never look the home up; a guarded call does", () => {
		const home = tempDir("senpi-6246-home-");
		const lookup = vi.fn(() => home);
		const path = join(home, ".senpi", "settings.json");

		assertSettingsWriteAllowedInTests(path, {}, lookup);
		assertSettingsWriteAllowedInTests(path, { ...underTest, SENPI_TEST_USE_REAL_AGENT_DIR: "1" }, lookup);
		assertAgentDirAllowedInTests(join(home, ".senpi", "agent"), ".senpi", {}, lookup);
		expect(lookup).not.toHaveBeenCalled();

		expect(() => assertSettingsWriteAllowedInTests(path, underTest, lookup)).toThrow(RealAgentDirInTestError);
		expect(lookup).toHaveBeenCalledTimes(1);
	});
});

describe("without the preload's canonicalization, as in a process a test spawns (senpi#8526)", () => {
	const installed: unknown = Reflect.get(globalThis, AGENT_DIR_GUARD_PATH_FORMS_KEY);
	const platform = Object.getOwnPropertyDescriptor(process, "platform");

	afterEach(() => {
		Reflect.set(globalThis, AGENT_DIR_GUARD_PATH_FORMS_KEY, installed);
		if (platform) Object.defineProperty(process, "platform", platform);
	});

	function asSpawnedOn(os: NodeJS.Platform): void {
		Reflect.deleteProperty(globalThis, AGENT_DIR_GUARD_PATH_FORMS_KEY);
		Object.defineProperty(process, "platform", { ...platform, value: os });
	}

	test.each(["win32", "darwin"] as const)("a case variant of the config dir is refused on %s", (os) => {
		const home = tempDir("senpi-8526-home-");
		asSpawnedOn(os);
		expect(refusedIn(home)(join(home.toUpperCase(), ".SENPI", "settings.json"))).toThrow(RealAgentDirInTestError);
		expect(refusedIn(home)(join(home, "project", "settings.json"))).not.toThrow();
	});

	test("on a case-sensitive platform a case variant is another directory", () => {
		const home = tempDir("senpi-8526-home-");
		asSpawnedOn("linux");
		expect(refusedIn(home)(join(home, ".SENPI", "settings.json"))).not.toThrow();
		expect(refusedIn(home)(join(home, ".senpi", "settings.json"))).toThrow(RealAgentDirInTestError);
	});

	test("a hook that answers nothing leaves the path as written, never unguarded", () => {
		const home = tempDir("senpi-8526-home-");
		Reflect.set(globalThis, AGENT_DIR_GUARD_PATH_FORMS_KEY, () => []);
		expect(refusedIn(home)(join(home, ".senpi", "settings.json"))).toThrow(RealAgentDirInTestError);
	});
});

describe("the home the harness recorded is guarded beside the lookup (senpi#8527)", () => {
	test("its config dir is refused when the lookup answers another home, as Bun does under a redirected HOME", () => {
		const redirected = tempDir("senpi-8527-redirected-");
		const account = tempDir("senpi-8527-account-");
		const env = { ...underTest, SENPI_TEST_AGENT_DIR_GUARD_HOME: account };
		const refused = (path: string) => () => assertSettingsWriteAllowedInTests(path, env, () => redirected);
		expect(refused(join(account, ".senpi", "settings.json"))).toThrow(RealAgentDirInTestError);
		expect(refused(join(redirected, ".senpi", "settings.json"))).toThrow(RealAgentDirInTestError);
		expect(refused(join(account, "project", "settings.json"))).not.toThrow();
	});

	test("an empty recorded home adds no guarded directory", () => {
		const home = tempDir("senpi-8527-home-");
		const env = { ...underTest, SENPI_TEST_AGENT_DIR_GUARD_HOME: "" };
		const inWorkingDir = join(process.cwd(), ".senpi", "settings.json");
		expect(() => assertSettingsWriteAllowedInTests(inWorkingDir, env, () => home)).not.toThrow();
	});
});
