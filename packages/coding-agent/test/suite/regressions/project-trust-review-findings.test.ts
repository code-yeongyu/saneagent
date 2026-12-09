import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { createCompactionLanePolicy } from "../../../src/core/extensions/builtin/compaction/lane-policy.ts";
import {
	loadCodemodeSettings,
	type LoadCodemodeSettingsOptions,
} from "../../../../senpi-codemode/src/config/settings.ts";
import { hookTrustStorageScope } from "../../../src/core/extensions/builtin/hooks/trust.ts";
import { nodeFs, resolveLoopFile } from "../../../src/core/extensions/builtin/loop/loopfile.ts";
import { loadWebsearchConfig } from "../../../src/core/extensions/builtin/websearch/websearch/config.ts";
import type { ProjectTrustContext } from "../../../src/core/extensions/types.ts";
import { resolveProjectTrusted } from "../../../src/core/project-trust.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { classifyProjectPath } from "../../../src/core/trust-gated-content.ts";

describe("project trust: a session's decision wins over a saved one", () => {
	let home: string;
	let agentDir: string;
	let project: string;
	let originalHome: string | undefined;
	let originalAgentDir: string | undefined;

	beforeEach(async () => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "trust-review-findings-")));
		agentDir = join(home, "agent");
		project = join(home, "w", "repo");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ anthropicSubscriptionProvider: { resumeMode: "auto", compactionOwner: "sdk" } }),
		);
		originalHome = process.env.HOME;
		originalAgentDir = process.env.SENPI_CODING_AGENT_DIR;
		process.env.HOME = home;
		process.env.SENPI_CODING_AGENT_DIR = agentDir;
		await new ProjectTrustStore(agentDir).set(project, true);
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalAgentDir === undefined) delete process.env.SENPI_CODING_AGENT_DIR;
		else process.env.SENPI_CODING_AGENT_DIR = originalAgentDir;
		rmSync(home, { recursive: true, force: true });
	});

	const lane = { provider: "anthropic-subscription" };

	it("K1: a session that refused trust does not read the project's provider settings, even with a saved yes", () => {
		const policy = createCompactionLanePolicy();
		expect(policy.disablesSenpiCompaction({ cwd: project, model: lane, isProjectTrusted: () => false })).toBe(false);
	});

	it("K1 control: a session that trusts the folder reads them", () => {
		const policy = createCompactionLanePolicy();
		expect(policy.disablesSenpiCompaction({ cwd: project, model: lane, isProjectTrusted: () => true })).toBe(true);
	});

	it("K2: the codemode loader reads the project file only when the caller passes a decided trust", async () => {
		mkdirSync(join(project, ".senpi"), { recursive: true });
		writeFileSync(join(project, ".senpi", "codemode.json"), JSON.stringify({ languages: { js: false } }));
		const untrusted = await loadCodemodeSettings({ cwd: project, homeDir: home, projectTrusted: false });
		// A caller that passes no trust at all (the shape every caller had before the parameter was required).
		const noDecision = await loadCodemodeSettings({ cwd: project, homeDir: home } as LoadCodemodeSettingsOptions);
		expect(noDecision.source).not.toBe(join(project, ".senpi", "codemode.json"));
		const trusted = await loadCodemodeSettings({ cwd: project, homeDir: home, projectTrusted: true });
		expect(untrusted.source).not.toBe(join(project, ".senpi", "codemode.json"));
		expect(trusted.source).toBe(join(project, ".senpi", "codemode.json"));
	});
});

describe("readers outside the settings manager skip project files without a decided trust", () => {
	it("T4: project hooks get no trust scope in an untrusted session", () => {
		const handler = { source: { scope: "project" } } as Parameters<typeof hookTrustStorageScope>[0];
		expect(hookTrustStorageScope(handler, { projectTrusted: false })).toBeUndefined();
		expect(hookTrustStorageScope(handler, { projectTrusted: true })).toBe("project");
	});

	it("T4: the project loop file and websearch file are ignored without trust", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "trust-readers-")));
		try {
			const cwd = join(root, "repo");
			mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(join(cwd, CONFIG_DIR_NAME, "loop.md"), "project loop\n");
			writeFileSync(join(cwd, CONFIG_DIR_NAME, "websearch.json"), JSON.stringify({ provider: "brave" }));
			const loop = await resolveLoopFile({ cwd, homeDir: root, projectTrusted: false, fs: nodeFs, path: { join } });
			expect(loop.found && loop.path === join(cwd, CONFIG_DIR_NAME, "loop.md")).toBe(false);
			const search = await loadWebsearchConfig({ cwd, homeDir: root, projectTrusted: false });
			expect("source" in search ? search.source : undefined).not.toBe(join(cwd, CONFIG_DIR_NAME, "websearch.json"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("the trust prompt names what the folder would load from outside it", () => {
	it("T2: a subfolder's prompt lists the parent folder's settings file", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "trust-prompt-")));
		const originalHome = process.env.HOME;
		process.env.HOME = root;
		try {
			const parent = join(root, "repo");
			mkdirSync(join(parent, CONFIG_DIR_NAME), { recursive: true });
			writeFileSync(join(parent, CONFIG_DIR_NAME, "settings.json"), "{}\n");
			const cwd = join(parent, "sub");
			mkdirSync(cwd, { recursive: true });
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			let prompt = "";
			const projectTrustContext = {
				hasUI: true,
				ui: {
					select: async (title: string) => {
						prompt = title;
						return undefined;
					},
				},
			} as unknown as ProjectTrustContext;
			await resolveProjectTrusted({
				cwd,
				agentDir,
				trustStore: new ProjectTrustStore(agentDir),
				projectTrustContext,
			});
			expect(prompt).toContain(join(parent, CONFIG_DIR_NAME, "settings.json"));
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("project path classes", () => {
	it("K3: a rule folder inside gated content is still gated", () => {
		expect(classifyProjectPath(`${CONFIG_DIR_NAME}/extensions/.omo/rules/x.ts`)).toBe("gated");
		expect(classifyProjectPath(`${CONFIG_DIR_NAME}/skills/.claude/rules/x.md`)).toBe("gated");
		expect(classifyProjectPath(".pi/extensions/.cursor/rules/a.md")).toBe("gated");
	});

	it("K3b: a config file nested under a rule folder is still gated", () => {
		expect(classifyProjectPath(".omo/rules/sub/.pi/SYSTEM.md")).toBe("gated");
	});

	it("K3b: a config skill nested under a rule folder is still gated", () => {
		expect(classifyProjectPath(".omo/rules/a/b/.pi/skills/s/SKILL.md")).toBe("gated");
	});

	it("K3b: an .agents skill nested under a rule folder is still gated", () => {
		expect(classifyProjectPath(".claude/rules/x/.agents/skills/s/SKILL.md")).toBe("gated");
	});

	it("K3: only rule files in a top-level rule folder are loaded without trust", () => {
		expect(classifyProjectPath(".omo/rules/a.md")).toBe("loaded-untrusted");
		expect(classifyProjectPath("pkg/.claude/rules/nested/b.mdc")).toBe("loaded-untrusted");
		expect(classifyProjectPath(".omo/rules/a.ts")).not.toBe("loaded-untrusted");
		expect(classifyProjectPath(".pi/rules/a.ts")).toBe("gated");
	});
});
