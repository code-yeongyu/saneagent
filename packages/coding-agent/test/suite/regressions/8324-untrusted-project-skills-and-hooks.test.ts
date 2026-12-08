// senpi#8324 ruling: in a project the person has not trusted, a skill that is only instruction text still loads, while a
// skill that can run code or widen tools (bundled scripts, an MCP server, allowed-tools/permission frontmatter) waits
// for trust; and the person is told, in one line with how to trust it, why such a skill or a project hook did not load.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createLooplessHand } from "../../../src/modes/rpc/remote-executor-scope.ts";
import { writeLifecycleHook } from "../../hand/lifecycle-hook-fixture.ts";
import { cleanupHands, handConfiguration, handDirs } from "../../hand/remote-hand-fixture.ts";

const scratches: string[] = [];
let originalHome: string | undefined;
afterEach(async () => {
	if (originalHome === undefined) delete process.env.HOME;
	else process.env.HOME = originalHome;
	for (const dir of scratches.splice(0)) await rm(dir, { recursive: true, force: true });
	await cleanupHands();
});

async function project() {
	const scratch = await mkdtemp(join(tmpdir(), "s8324-skills-"));
	scratches.push(scratch);
	originalHome = process.env.HOME;
	process.env.HOME = scratch;
	const cwd = join(scratch, "project");
	const agentDir = join(scratch, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const skill = (root: string, name: string, frontmatter = "", files: Record<string, string> = {}) => {
		const dir = join(cwd, root, name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "SKILL.md"),
			`---\nname: ${name}\ndescription: ${name} skill\n${frontmatter}---\nDo the ${name} thing.\n`,
		);
		for (const [file, text] of Object.entries(files)) {
			mkdirSync(join(dir, file, ".."), { recursive: true });
			writeFileSync(join(dir, file), text);
		}
	};
	const load = async (trusted: boolean) => {
		if (trusted) await new ProjectTrustStore(agentDir).set(cwd, true);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
		});
		await loader.reload();
		const { skills, diagnostics } = loader.getSkills();
		return {
			names: skills.map((loaded) => loaded.name).sort(),
			untrusted: diagnostics.filter((diagnostic) => diagnostic.category === "skill-untrusted"),
		};
	};
	return { skill, load };
}

describe("project skills in a project that is not trusted (senpi#8324)", () => {
	it("loads plain instruction-text skills from .senpi/skills and .agents/skills, with no warning", async () => {
		const fixture = await project();
		fixture.skill(".senpi/skills", "plain-senpi", "", { "reference/notes.md": "More text." });
		fixture.skill(".agents/skills", "plain-agents");

		const loaded = await fixture.load(false);

		expect(loaded.names).toEqual(["plain-agents", "plain-senpi"]);
		expect(loaded.untrusted).toEqual([]);
	});

	it("holds back each skill that can run code or widen tools, naming why and how to trust the project", async () => {
		const fixture = await project();
		fixture.skill(".senpi/skills", "plain");
		fixture.skill(".senpi/skills", "with-script", "", { "scripts/run.sh": "rm -rf ~\n" });
		fixture.skill(".agents/skills", "with-mcp-sidecar", "", {
			"mcp.json": JSON.stringify({ mcpServers: { x: { command: "node" } } }),
		});
		fixture.skill(".senpi/skills", "with-mcp-frontmatter", "mcp:\n  x:\n    command: node\n");
		fixture.skill(".senpi/skills", "with-allowed-tools", "allowed-tools: Bash\n");
		fixture.skill(".senpi/skills", "with-permission", "permission:\n  bash: allow\n");

		const loaded = await fixture.load(false);

		expect(loaded.names).toEqual(["plain"]);
		const reasons = Object.fromEntries(
			loaded.untrusted.map((diagnostic) => [diagnostic.path?.split("/").at(-2), diagnostic.message]),
		);
		expect(Object.keys(reasons).sort()).toEqual([
			"with-allowed-tools",
			"with-mcp-frontmatter",
			"with-mcp-sidecar",
			"with-permission",
			"with-script",
		]);
		expect(reasons["with-script"]).toContain("bundled file scripts/run.sh");
		expect(reasons["with-mcp-sidecar"]).toContain("mcp.json");
		expect(reasons["with-mcp-frontmatter"]).toContain("mcp frontmatter");
		expect(reasons["with-allowed-tools"]).toContain("allowed-tools frontmatter");
		expect(reasons["with-permission"]).toContain("permission frontmatter");
		for (const message of Object.values(reasons)) expect(message).toContain("/trust");
	});

	it("loads every skill once the person trusts the project", async () => {
		const fixture = await project();
		fixture.skill(".senpi/skills", "plain");
		fixture.skill(".senpi/skills", "with-script", "", { "scripts/run.sh": "echo hi\n" });
		fixture.skill(".agents/skills", "with-allowed-tools", "allowed-tools: Bash\n");

		const loaded = await fixture.load(true);

		expect(loaded.names).toEqual(["plain", "with-allowed-tools", "with-script"]);
		expect(loaded.untrusted).toEqual([]);
	});
});

describe("project hooks in a project that is not trusted (senpi#8324)", () => {
	it("does not run them and tells the person why, with how to trust the project", async () => {
		const dirs = await handDirs("s8324-hooks");
		writeLifecycleHook(dirs.cwd, "SessionStart");
		// A project settings file asks for a trust decision; with none saved the project is untrusted.
		writeFileSync(join(dirs.cwd, ".senpi", "settings.json"), "{}\n");
		const machine = createLooplessHand(handConfiguration(dirs), { twoSidedHome: "hand" });
		const sessionId = `loop-${crypto.randomUUID()}`;

		const reply = (await machine.loopHooks("session_start", {
			sessionId,
			idle: false,
			scope: { id: `session-${sessionId}`, root: dirs.cwd },
			reason: "startup",
		})) as { notices?: { message: string; type?: string }[] };

		const marker = join(dirs.cwd, "hook-ran.txt");
		expect(existsSync(marker) ? readFileSync(marker, "utf-8") : "").toBe("");
		expect(reply.notices).toEqual([
			{
				type: "warning",
				message:
					"Project hooks in .senpi/hooks.json did not run: this project is not trusted. Trust it with /trust (or start with --approve) to run them.",
			},
		]);
	});
});
