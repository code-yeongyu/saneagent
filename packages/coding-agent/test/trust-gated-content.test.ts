import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import { PROJECT_RULE_SUBDIRS } from "../src/core/extensions/builtin/rules/rules/constants.ts";
import {
	classifyProjectPath,
	isTrustGatedPath,
	listTrustGatedProjectContent,
	resolveProjectSettingsSource,
	TRUST_GATED_PROJECT_CONTENT,
} from "../src/core/trust-gated-content.ts";

describe("the trust-gated path predicate", () => {
	it("gates anything strictly inside a config folder or an .agents/skills folder, at any depth, any case", () => {
		for (const path of [
			`${CONFIG_DIR_NAME}/settings.json`,
			".pi/settings.jsonc",
			".senpi/extensions/x.ts",
			"packages/app/.PI/Settings.JSON",
			".agents/skills",
			"a/b/.agents/skills/s/SKILL.md",
		]) {
			expect(isTrustGatedPath(path), path).toBe(true);
		}
	});

	it("does not gate a bare config folder, instruction files or look-alikes", () => {
		for (const path of [CONFIG_DIR_NAME, "src/index.ts", "AGENTS.md", "docs/settings.json", ".agents/readme.md"]) {
			expect(isTrustGatedPath(path), path).toBe(false);
		}
	});

	it("answers true for a path that is not canonical", () => {
		for (const path of ["", "/abs/.pi/x", "a/../.pi/x", "a//b", "./x", "a\\b"]) {
			expect(isTrustGatedPath(path), path).toBe(true);
		}
	});

	it("classifies the rules engine's own folders as loaded without trust, from its own list", () => {
		for (const [parent, sub] of PROJECT_RULE_SUBDIRS) {
			expect(classifyProjectPath(`${parent}/${sub}/a.md`)).toBe("loaded-untrusted");
			expect(classifyProjectPath(`pkg/${parent}/${sub}/nested/a.md`)).toBe("loaded-untrusted");
		}
		expect(classifyProjectPath(".pi/settings.json")).toBe("gated");
		expect(classifyProjectPath("src/a.ts")).toBe("neither");
	});
});

describe("the gated content of a folder", () => {
	let home: string;
	let originalHome: string | undefined;

	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "trust-gated-content-")));
		originalHome = process.env.HOME;
		process.env.HOME = home;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		chmodSync(home, 0o700);
		rmSync(home, { recursive: true, force: true });
	});

	function touch(path: string): void {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "{}\n");
	}

	it("every listed path is gated by the predicate, relative to a root above it (contract)", () => {
		const root = join(home, "repo");
		for (const name of TRUST_GATED_PROJECT_CONTENT.files) touch(join(root, CONFIG_DIR_NAME, name));
		for (const name of TRUST_GATED_PROJECT_CONTENT.directories)
			mkdirSync(join(root, ".pi", name), { recursive: true });
		mkdirSync(join(root, ".agents", "skills"), { recursive: true });
		mkdirSync(join(root, ".git"), { recursive: true });
		const cwd = join(root, "pkg");
		mkdirSync(cwd, { recursive: true });
		for (const dir of [root, cwd]) {
			const listed = listTrustGatedProjectContent(dir, join(home, "agent"));
			expect(listed.length).toBeGreaterThan(0);
			for (const path of listed) {
				expect(isTrustGatedPath(relative(root, path).split(sep).join("/")), path).toBe(true);
			}
		}
	});

	it("ignores an ancestor config folder inside a world-writable folder; the folder's own one still counts", () => {
		const shared = join(home, "shared");
		touch(join(shared, CONFIG_DIR_NAME, "settings.json"));
		chmodSync(shared, 0o777);
		const cwd = join(shared, "work");
		mkdirSync(cwd, { recursive: true });
		expect(resolveProjectSettingsSource(cwd, home)).toBeUndefined();
		expect(resolveProjectSettingsSource(shared, home)?.path).toBe(join(shared, CONFIG_DIR_NAME, "settings.json"));
		chmodSync(shared, 0o755);
		expect(resolveProjectSettingsSource(cwd, home)?.path).toBe(join(shared, CONFIG_DIR_NAME, "settings.json"));
	});
});
