import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	activeBunSkillPath,
	bundledBunSkillPath,
	bunVersionSupportsSkill,
	createBunSkillDiscoverHandler,
	registerBunSkillContribution,
} from "../src/extension/skill-contribution.ts";

const bunSkillMd = join(import.meta.dirname, "..", "src", "skill", "bun", "SKILL.md");
const bunSkillRefs = join(import.meta.dirname, "..", "src", "skill", "bun", "references");

describe("bunVersionSupportsSkill", () => {
	it.each([
		{ version: "1.4.0", expected: true },
		{ version: "1.4.1", expected: true },
		{ version: "2.0.0", expected: true },
		{ version: "1.3.9", expected: false },
		{ version: "0.9.0", expected: false },
		{ version: undefined, expected: false },
		{ version: "garbage", expected: false },
	])("maps $version to $expected", ({ version, expected }) => {
		expect(bunVersionSupportsSkill(version)).toBe(expected);
	});
});

describe("bundledBunSkillPath", () => {
	it("returns the absolute bun SKILL.md path that exists on disk", () => {
		const result = bundledBunSkillPath();
		expect(result).toBe(bunSkillMd);
		expect(result !== undefined && existsSync(result)).toBe(true);
	});
});

describe("activeBunSkillPath", () => {
	it("returns the bundled SKILL.md path on a bun >= 1.4 kernel", () => {
		expect(activeBunSkillPath(() => "1.4.2")).toBe(bunSkillMd);
	});

	it.each([{ version: "1.3.0" }, { version: undefined }, { version: "not-a-version" }])(
		"returns undefined for kernel version $version",
		({ version }) => {
			expect(activeBunSkillPath(() => version)).toBeUndefined();
		},
	);
});

describe("bundledBunSkillPath in a compiled-binary layout", () => {
	let tempDir: string | undefined;

	afterEach(() => {
		if (tempDir !== undefined) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("resolves the sidecar skill next to the executable when the embedded path is absent", () => {
		tempDir = mkdtempSync(join(tmpdir(), "codemode-skill-sidecar-"));
		const binaryDir = join(tempDir, "bin");
		const sidecarSkill = join(
			binaryDir,
			"node_modules",
			"@code-yeongyu",
			"senpi-codemode",
			"src",
			"skill",
			"bun",
			"SKILL.md",
		);
		mkdirSync(dirname(sidecarSkill), { recursive: true });
		writeFileSync(sidecarSkill, "---\nname: bun\n---\n# Bun 1.4\n");

		const result = bundledBunSkillPath(join(tempDir, "embedded", "extension"), {
			bunVersion: "1.4.0",
			executablePath: join(binaryDir, "pi"),
		});

		expect(result).toBe(sidecarSkill);
	});

	it("reports a missing skill on stderr so RPC stdout stays protocol-clean", async () => {
		vi.resetModules();
		const fresh = await import("../src/extension/skill-contribution.ts");
		tempDir = mkdtempSync(join(tmpdir(), "codemode-skill-missing-"));
		const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			const result = fresh.bundledBunSkillPath(join(tempDir, "embedded", "extension"), {
				bunVersion: "1.4.0",
				executablePath: join(tempDir, "bin", "pi"),
			});

			expect(result).toBeUndefined();
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(debugSpy).not.toHaveBeenCalled();
			expect(logSpy).not.toHaveBeenCalled();

			// The notice names BOTH probed locations: a compiled binary never has the
			// module-relative asset, so the sidecar path is the actionable one.
			const notice = String(errorSpy.mock.calls[0]?.[0] ?? "");
			expect(notice).toContain(join(tempDir, "embedded", "skill", "bun", "SKILL.md"));
			expect(notice).toContain(
				join(tempDir, "bin", "node_modules", "@code-yeongyu", "senpi-codemode", "src", "skill", "bun", "SKILL.md"),
			);
		} finally {
			debugSpy.mockRestore();
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	});
});

describe("createBunSkillDiscoverHandler", () => {
	it("contributes the bundled skill when the eval kernel runs bun 1.4.2", async () => {
		const handler = createBunSkillDiscoverHandler(() => "1.4.2");
		await expect(Promise.resolve(handler())).resolves.toEqual({ skillPaths: [bunSkillMd] });
	});

	it("contributes nothing when the eval kernel runs bun 1.3.0", async () => {
		const handler = createBunSkillDiscoverHandler(() => "1.3.0");
		await expect(Promise.resolve(handler())).resolves.toBeUndefined();
	});

	it("contributes nothing on a node kernel, regardless of any bun binary on PATH", async () => {
		const handler = createBunSkillDiscoverHandler(() => undefined);
		await expect(Promise.resolve(handler())).resolves.toBeUndefined();
	});

	it("contributes nothing when the kernel version is unparseable", async () => {
		const handler = createBunSkillDiscoverHandler(() => "not-a-version");
		await expect(Promise.resolve(handler())).resolves.toBeUndefined();
	});
});

describe("registerBunSkillContribution", () => {
	it("registers one resources_discover handler that contributes on a bun >= 1.4 kernel", async () => {
		const registrations: Array<{
			event: "resources_discover";
			handler: (
				event: unknown,
				ctx: unknown,
			) => Promise<{ skillPaths?: string[] } | undefined> | { skillPaths?: string[] } | undefined;
		}> = [];
		const pi = {
			on(
				event: "resources_discover",
				handler: (
					event: unknown,
					ctx: unknown,
				) => Promise<{ skillPaths?: string[] } | undefined> | { skillPaths?: string[] } | undefined,
			): void {
				registrations.push({ event, handler });
			},
		};

		registerBunSkillContribution(pi, () => "1.4.5");

		expect(registrations).toHaveLength(1);
		expect(registrations[0]?.event).toBe("resources_discover");
		await expect(Promise.resolve(registrations[0]?.handler({}, {}))).resolves.toEqual({ skillPaths: [bunSkillMd] });
	});
});

describe("bun skill assets", () => {
	it("pins the SKILL.md frontmatter the skill loader reads: one block carrying name: bun", () => {
		const text = readFileSync(bunSkillMd, "utf8");
		expect(text.match(/^---$/gm)).toHaveLength(2);
		expect(text).toContain("name: bun");
	});

	it("qualifies process.execPath as a Bun launcher: standalone Bun only, PATH shim in a compiled host (omo#12569)", () => {
		// The bundled Bun skill once told agents to re-spawn Bun as
		// process.execPath unconditionally. Inside a compiled host (the OmO
		// engine, any --compile binary) execPath is the host binary itself,
		// so a script path passed to it starts another agent instead of
		// running the script. The qualification must sit on the advice's own
		// line in every file that gives it — file-wide toContain cannot tell
		// whether it sits next to the advice, and harmless rewording
		// elsewhere would break it. SKILL.md rule 5 sends agents to
		// references/test.md first, so the traps table carries it too.
		const lineWith = (text: string, needle: string) => {
			const lines = text.split("\n").filter((line) => line.includes(needle));
			expect(lines.length).toBeGreaterThan(0);
			return lines;
		};
		const skill = readFileSync(bunSkillMd, "utf8");
		const skillRule = lineWith(skill, "re-spawns Bun as `process.execPath`");
		expect(skillRule).toHaveLength(1);
		expect(skillRule[0]).toContain("standalone Bun");
		expect(skillRule[0]).toContain("omo#12569");
		expect(skillRule[0]).toMatch(/compiled host/);
		const recipes = readFileSync(join(bunSkillRefs, "session-recipes.md"), "utf8");
		const respawnLine = lineWith(recipes, "Re-spawning Bun:");
		expect(respawnLine).toHaveLength(1);
		expect(respawnLine[0]).toContain("standalone Bun");
		expect(respawnLine[0]).toContain("omo#12569");
		expect(respawnLine[0]).toMatch(/compiled binary/);
		const traps = readFileSync(join(bunSkillRefs, "test.md"), "utf8");
		const trapRow = lineWith(traps, 'Respawned `"bun"` is not this Bun');
		expect(trapRow).toHaveLength(1);
		expect(trapRow[0]).toContain("standalone Bun");
		expect(trapRow[0]).toContain("omo#12569");
		expect(trapRow[0]).toMatch(/compiled host/);
	});
});
