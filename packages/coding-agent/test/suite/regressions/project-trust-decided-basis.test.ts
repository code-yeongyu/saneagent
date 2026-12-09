import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import type { LoadExtensionsResult } from "../../../src/core/extensions/types.ts";
import { projectTrustBasisOf } from "../../../src/core/project-trust.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { resolveLooplessSettings } from "../../../src/modes/rpc/loopless-runtime-settings.ts";

const NO_EXTENSIONS = { extensions: [], errors: [] } as unknown as LoadExtensionsResult;

describe("project content is read only on a decided trust", () => {
	let home: string;
	let agentDir: string;
	let originalHome: string | undefined;

	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "trust-decided-basis-")));
		agentDir = join(home, "agent");
		mkdirSync(agentDir, { recursive: true });
		originalHome = process.env.HOME;
		process.env.HOME = home;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		rmSync(home, { recursive: true, force: true });
	});

	function folder(name: string, files: Record<string, string> = {}): string {
		const dir = join(home, "w", name);
		mkdirSync(dir, { recursive: true });
		for (const [relative, content] of Object.entries(files)) {
			const path = join(dir, relative.replaceAll("<cfg>", CONFIG_DIR_NAME));
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, content);
		}
		return dir;
	}

	async function open(cwd: string, args: string[] = []) {
		const startup = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const { settingsManager, reloadOptions } = await resolveLooplessSettings(
			{ parsed: parseArgs(args), cwd, agentDir, appMode: "rpc" },
			startup,
			{ cwd },
			[],
		);
		// As the resource loader does on its first load: ask the resolver, then apply its answer.
		const resolve = reloadOptions?.resolveProjectTrust;
		if (resolve !== undefined) settingsManager.setProjectTrusted(await resolve({ extensionsResult: NO_EXTENSIONS }));
		return settingsManager;
	}

	it("a jsonc-only folder with no decision reads none of its settings", async () => {
		const cwd = folder("jsonc", { "<cfg>/settings.jsonc": '{ // c\n "packages": ["../tools/x"] }\n' });
		const settings = await open(cwd);
		expect(settings.isProjectTrusted()).toBe(false);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
		expect(settings.getProjectSettings()).toEqual({});
	});

	it("a subfolder of a folder with settings reads none of them without a decision", async () => {
		const root = folder("parent", { "<cfg>/settings.json": '{"packages":["../../tools/x"]}\n' });
		const cwd = join(root, "sub");
		mkdirSync(cwd, { recursive: true });
		const settings = await open(cwd);
		expect(settings.isProjectTrusted()).toBe(false);
		expect(settings.getProjectSettings()).toEqual({});
	});

	it("a clean folder is vacuous: nothing is read and an engine settings write is refused", async () => {
		const cwd = folder("clean");
		const settings = await open(cwd);
		expect(settings.getProjectTrustBasis()).toBe("vacuous");
		expect(settings.isProjectTrusted()).toBe(false);
		await expect(settings.setProjectSetting("packages", ["../tools/x"])).rejects.toThrow(/not trusted/);
		expect(existsSync(join(cwd, CONFIG_DIR_NAME, "settings.json"))).toBe(false);
	});

	it("a 'do not trust' saved after a clean folder opened is the basis read first, before any trust read", async () => {
		const cwd = folder("clean-then-no");
		const settings = await open(cwd);
		await new ProjectTrustStore(agentDir).set(cwd, false);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
	});

	it("a saved 'do not trust' wins even when nothing is gated", async () => {
		const cwd = folder("saved-no");
		await new ProjectTrustStore(agentDir).set(cwd, false);
		const settings = await open(cwd);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
	});

	it("an explicit --approve launch reports a decided basis and reads the settings", async () => {
		const cwd = folder("approved", { "<cfg>/settings.jsonc": '{ "theme": "dark" }\n' });
		const settings = await open(cwd, ["--approve"]);
		expect(settings.getProjectTrustBasis()).toBe("decided");
		expect(settings.isProjectTrusted()).toBe(true);
		expect(settings.getProjectSettings()).toMatchObject({ theme: "dark" });
	});

	it("T6: an explicit --no-approve launch reports an untrusted basis, even with a saved yes", async () => {
		const cwd = folder("refused", { "<cfg>/settings.json": '{ "theme": "dark" }\n' });
		await new ProjectTrustStore(agentDir).set(cwd, true);
		const settings = await open(cwd, ["--no-approve"]);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
		expect(settings.getProjectSettings()).toEqual({});
	});

	it("a saved yes on the parent folder decides for a subfolder", async () => {
		const root = folder("trusted-parent", { "<cfg>/settings.json": '{ "theme": "dark" }\n' });
		const cwd = join(root, "sub");
		mkdirSync(cwd, { recursive: true });
		await new ProjectTrustStore(agentDir).set(root, true);
		const settings = await open(cwd);
		expect(settings.getProjectTrustBasis()).toBe("decided");
		expect(settings.getProjectSettings()).toMatchObject({ theme: "dark" });
	});

	it("names the basis from its inputs", () => {
		const base = { trusted: false, nothingGated: true, savedProjectTrust: null, explicit: false };
		expect(projectTrustBasisOf({ ...base, trusted: true, explicit: true })).toBe("decided");
		expect(projectTrustBasisOf(base)).toBe("vacuous");
		expect(projectTrustBasisOf({ ...base, savedProjectTrust: false })).toBe("untrusted");
		expect(projectTrustBasisOf({ ...base, nothingGated: false })).toBe("untrusted");
		expect(projectTrustBasisOf({ ...base, explicit: true })).toBe("untrusted");
	});
});
