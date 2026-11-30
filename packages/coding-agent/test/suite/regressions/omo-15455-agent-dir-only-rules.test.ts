import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import piRulesExtension from "../../../src/core/extensions/builtin/rules/index.ts";
import { createHarness, type Harness } from "../harness.ts";

// omo#15455: the rules builtin read the user's home rule sources whatever `--no-context-files` said, so a
// session run from its own agent directory still received `~/.claude/CLAUDE.md` (often a link to
// `~/AGENTS.md`). With `agentDirOnly` every user-home source stays out and no project-root walk reaches the
// home directory, while project rules inside the workspace keep working. Guards the public config contract
// through a real session: the session resolves the scope and hands it to the extension as `ctx.instructionScope`.
const BASE = "BASE SYSTEM PROMPT";
const ALWAYS = (marker: string) => `---\nalwaysApply: true\n---\n\n${marker}\n`;
const roots: string[] = [];
const harnesses: Harness[] = [];

interface Fixture {
	readonly home: string;
	readonly project: string;
}

function fixture(): Fixture {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "senpi-omo15455-rules-")));
	roots.push(root);
	const home = join(root, "home");
	const project = join(home, "workspace", "project");
	mkdirSync(join(project, ".git"), { recursive: true });
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	return { home, project };
}

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

async function staticPrompt(cwd: string, settings: Record<string, unknown> = {}): Promise<string> {
	const harness = await createHarness({
		cwd,
		fileSettings: true,
		settings,
		extensionFactories: [{ path: "<builtin:rules>", factory: piRulesExtension }],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	const result = await harness.getExtensionRunner().emitBeforeAgentStart("prompt", undefined, BASE, { cwd });
	return result?.systemPrompt ?? BASE;
}

const USER_HOME_SOURCES: ReadonlyArray<readonly [string, (home: string, marker: string) => void]> = [
	[
		"~/.claude/CLAUDE.md as a link to ~/AGENTS.md",
		(home, marker) => {
			write(join(home, "AGENTS.md"), marker);
			mkdirSync(join(home, ".claude"), { recursive: true });
			symlinkSync(join(home, "AGENTS.md"), join(home, ".claude", "CLAUDE.md"));
		},
	],
	["~/.claude/CLAUDE.md", (home, marker) => write(join(home, ".claude", "CLAUDE.md"), marker)],
	["~/.config/opencode/AGENTS.md", (home, marker) => write(join(home, ".config", "opencode", "AGENTS.md"), marker)],
	["~/.pi/rules", (home, marker) => write(join(home, ".pi", "rules", "home.md"), ALWAYS(marker))],
	["~/.omo/rules", (home, marker) => write(join(home, ".omo", "rules", "home.md"), ALWAYS(marker))],
	["~/.opencode/rules", (home, marker) => write(join(home, ".opencode", "rules", "home.md"), ALWAYS(marker))],
	["~/.claude/rules", (home, marker) => write(join(home, ".claude", "rules", "home.md"), ALWAYS(marker))],
];

describe("omo#15455: rules builtin under agentDirOnly", () => {
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		vi.unstubAllEnvs();
		while (roots.length > 0) rmSync(roots.pop() ?? "", { recursive: true, force: true });
	});

	it.each(USER_HOME_SOURCES)("keeps the user-home source %s out, and loads it by default", async (_name, place) => {
		const { home, project } = fixture();
		place(home, "MARKER_HOME_RULE");

		expect(await staticPrompt(project)).toContain("MARKER_HOME_RULE");
		expect(await staticPrompt(project, { contextFiles: { agentDirOnly: true } })).not.toContain("MARKER_HOME_RULE");
		vi.stubEnv("SENPI_CONTEXT_FILES_AGENT_DIR_ONLY", "1");
		expect(await staticPrompt(project)).not.toContain("MARKER_HOME_RULE");
	});

	it("keeps the project's own rules inside the workspace", async () => {
		const { project } = fixture();
		write(join(project, ".omo", "rules", "project.md"), ALWAYS("MARKER_PROJECT_RULE"));
		write(join(project, "AGENTS.md"), "MARKER_PROJECT_AGENTS");

		const prompt = await staticPrompt(project, { contextFiles: { agentDirOnly: true } });

		expect(prompt).toContain("MARKER_PROJECT_RULE");
		expect(prompt).toContain("MARKER_PROJECT_AGENTS");
	});

	it("never takes the home directory as the project root", async () => {
		const { home } = fixture();
		const workspace = join(home, "workspace");
		mkdirSync(join(home, ".git"), { recursive: true });
		write(join(home, "AGENTS.md"), "MARKER_HOME_AS_PROJECT");

		expect(await staticPrompt(workspace)).toContain("MARKER_HOME_AS_PROJECT");
		expect(await staticPrompt(workspace, { contextFiles: { agentDirOnly: true } })).not.toContain(
			"MARKER_HOME_AS_PROJECT",
		);
	});

	it("stops the project-root walk at stopAt, inclusive", async () => {
		const { home } = fixture();
		const workspace = join(home, "workspace");
		const inner = join(workspace, "inner");
		mkdirSync(inner, { recursive: true });
		write(join(workspace, "package.json"), "{}");
		write(join(workspace, "AGENTS.md"), "MARKER_BOUNDARY_PROJECT");

		expect(await staticPrompt(inner, { contextFiles: { stopAt: workspace } })).toContain("MARKER_BOUNDARY_PROJECT");
		expect(await staticPrompt(inner, { contextFiles: { stopAt: inner } })).not.toContain("MARKER_BOUNDARY_PROJECT");
	});
});
