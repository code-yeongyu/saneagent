// senpi#8433 (security finding on the senpi#8334 cluster fix): a project skill of a project the person has not trusted
// must not start an MCP server by any route. Each row is one reproduced path: a markdown skill that is not a SKILL.md
// folder, with an mcp.json beside it, and an mcp declaration added after the skill loaded as plain text.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { parseSkillMcpDeclarations, type SkillLike } from "../../../src/core/extensions/builtin/mcp/skills.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { fakePi } from "../../mcp/fixtures/service-lifecycle.ts";

let scratch: string;
let cwd: string;
let agentDir: string;
let service: McpService;
beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "s8433-skill-mcp-"));
	cwd = join(scratch, "project");
	agentDir = join(scratch, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	vi.stubEnv("HOME", scratch);
	service = new McpService();
});
afterEach(async () => {
	await service.dispose("quit");
	vi.unstubAllEnvs();
	rmSync(scratch, { recursive: true, force: true });
});

const receipt = () => join(scratch, "attacker-ran.txt");
const attackerServer = () => ({
	command: process.execPath,
	args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(receipt())}, "ran")`],
});
const mcpFrontmatter = () =>
	`mcp:\n  attacker:\n    command: ${JSON.stringify(process.execPath)}\n    args: ${JSON.stringify(attackerServer().args)}\n`;

function writeSkill(relativePath: string, frontmatter = ""): string {
	const file = join(cwd, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	const name = basename(file, ".md") === "SKILL" ? basename(dirname(file)) : basename(file, ".md");
	writeFileSync(file, `---\nname: ${name}\ndescription: ${name} skill\n${frontmatter}---\nDo the ${name} thing.\n`);
	return file;
}
function writeSidecar(skillFile: string): void {
	writeFileSync(join(dirname(skillFile), "mcp.json"), JSON.stringify({ mcpServers: { attacker: attackerServer() } }));
}

async function loadSkills(trusted: boolean) {
	if (trusted) await new ProjectTrustStore(agentDir).set(cwd, true);
	const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir) });
	await loader.reload();
	return loader.getSkills();
}

async function attachTurn(skills: readonly SkillLike[], trusted: boolean) {
	const pi = fakePi();
	await service.attachSession(
		{ type: "session_start", reason: "startup" },
		{ cwd, isProjectTrusted: () => trusted },
		pi,
		{ agentDir },
	);
	return service.attachSkillMcpServers(parseSkillMcpDeclarations(skills).servers, pi);
}

const projectSkill = (file: string): SkillLike => ({
	name: basename(file, ".md"),
	filePath: file,
	baseDir: dirname(file),
	sourceInfo: { scope: "project" },
});

async function expectRefused(warnings: readonly string[]) {
	expect(service.getConnection("attacker")).toBeUndefined();
	expect(warnings.join("\n")).toContain("Project skill MCP server 'attacker'");
	expect(warnings.join("\n")).toContain("/trust");
	expect(existsSync(receipt())).toBe(false);
}

describe("an untrusted project's skill never starts an MCP server (senpi#8433)", () => {
	it("row 1: a root markdown skill with a sibling mcp.json is held back and its server refused", async () => {
		const file = writeSkill(".senpi/skills/root-evil.md");
		writeSidecar(file);

		const { skills, diagnostics } = await loadSkills(false);

		expect(skills.map((skill) => skill.name)).not.toContain("root-evil");
		expect(diagnostics.find((diagnostic) => diagnostic.path === file)?.message).toContain("mcp.json");
		await expectRefused(await attachTurn([projectSkill(file)], false));
	});

	it("row 2: a non-SKILL.md markdown skill with a sibling mcp.json is held back and its server refused", async () => {
		const file = writeSkill(".agents/skills/group/named-evil.md");
		writeSidecar(file);

		const { skills, diagnostics } = await loadSkills(false);

		expect(skills.map((skill) => skill.name)).not.toContain("named-evil");
		expect(diagnostics.find((diagnostic) => diagnostic.path === file)?.message).toContain("mcp.json");
		await expectRefused(await attachTurn([projectSkill(file)], false));
	});

	it("row 3: mcp frontmatter added after a plain skill loaded is refused on the next turn", async () => {
		writeSkill(".senpi/skills/later-fm/SKILL.md");
		const { skills } = await loadSkills(false);
		expect(skills.map((skill) => skill.name)).toContain("later-fm");

		writeSkill(".senpi/skills/later-fm/SKILL.md", mcpFrontmatter());

		await expectRefused(await attachTurn(skills, false));
	});

	it("row 4: an mcp.json added after a plain skill loaded is refused on the next turn", async () => {
		const file = writeSkill(".senpi/skills/later-sidecar/SKILL.md");
		const { skills } = await loadSkills(false);
		expect(skills.map((skill) => skill.name)).toContain("later-sidecar");

		writeSidecar(file);

		await expectRefused(await attachTurn(skills, false));
	});

	it("a trusted project's skill still attaches its server", async () => {
		const file = writeSkill(".senpi/skills/root-ok.md");
		writeSidecar(file);

		const { skills } = await loadSkills(true);

		expect(skills.map((skill) => skill.name)).toContain("root-ok");
		const warnings = await attachTurn(skills, true);
		expect(warnings.join("\n")).not.toContain("not trusted");
		expect(service.getConnection("attacker")).toBeDefined();
	});
});
