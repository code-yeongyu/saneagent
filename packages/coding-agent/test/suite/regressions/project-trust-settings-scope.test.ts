import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { resolveSettingsSource } from "../../../src/core/settings-manager.ts";
import {
	hasTrustRequiringProjectResources,
	hasTrustRequiringProjectResourcesAsync,
} from "../../../src/core/trust-requiring-resources.ts";

type Layout = {
	readonly name: string;
	readonly files: readonly string[];
	readonly dirs: readonly string[];
	readonly cwd: string;
	readonly settingsLoaded: boolean;
};

const LAYOUTS: readonly Layout[] = [
	{
		name: "settings.json in the folder's config dir",
		files: ["w/<cfg>/settings.json"],
		dirs: [],
		cwd: "w",
		settingsLoaded: true,
	},
	{
		name: "settings.jsonc alone in the folder's config dir",
		files: ["w/<cfg>/settings.jsonc"],
		dirs: [],
		cwd: "w",
		settingsLoaded: true,
	},
	{
		name: "settings.json in a parent's config dir",
		files: ["w/<cfg>/settings.json"],
		dirs: ["w/sub"],
		cwd: "w/sub",
		settingsLoaded: true,
	},
	{
		name: "settings.jsonc in a parent's config dir",
		files: ["w/<cfg>/settings.jsonc"],
		dirs: ["w/sub"],
		cwd: "w/sub",
		settingsLoaded: true,
	},
	{
		name: "settings.json two folders up",
		files: ["w/<cfg>/settings.json"],
		dirs: ["w/a/b"],
		cwd: "w/a/b",
		settingsLoaded: true,
	},
	{
		name: "a nearer empty config dir hides the parent's settings",
		files: ["w/<cfg>/settings.json"],
		dirs: ["w/sub/<cfg>"],
		cwd: "w/sub",
		settingsLoaded: false,
	},
	{ name: "an empty folder", files: [], dirs: ["w"], cwd: "w", settingsLoaded: false },
];

describe("project trust covers every settings file the loader reads", () => {
	let home: string;
	let originalHome: string | undefined;

	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "trust-settings-scope-")));
		originalHome = process.env.HOME;
		process.env.HOME = home;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		rmSync(home, { recursive: true, force: true });
	});

	function build(layout: Layout): string {
		const at = (relative: string) => join(home, relative.replaceAll("<cfg>", CONFIG_DIR_NAME));
		for (const dir of layout.dirs) mkdirSync(at(dir), { recursive: true });
		for (const file of layout.files) {
			mkdirSync(join(at(file), ".."), { recursive: true });
			writeFileSync(at(file), "{}\n");
		}
		mkdirSync(at(layout.cwd), { recursive: true });
		return at(layout.cwd);
	}

	for (const layout of LAYOUTS) {
		it(`${layout.name}: the loader reads a settings file exactly in the expected layouts`, () => {
			const cwd = build(layout);
			const loaded = resolveSettingsSource(cwd, join(home, "agent"), "project", home) !== undefined;
			expect(loaded).toBe(layout.settingsLoaded);
		});

		it(`${layout.name}: the folder asks for trust exactly when the loader reads a settings file (sync)`, () => {
			expect(hasTrustRequiringProjectResources(build(layout), join(home, "agent"))).toBe(layout.settingsLoaded);
		});

		it(`${layout.name}: the folder asks for trust exactly when the loader reads a settings file (async)`, async () => {
			expect(await hasTrustRequiringProjectResourcesAsync(build(layout), join(home, "agent"))).toBe(
				layout.settingsLoaded,
			);
		});
	}
});
