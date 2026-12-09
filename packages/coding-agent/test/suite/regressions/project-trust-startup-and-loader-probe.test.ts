/**
 * N5: managers built at startup take the launch flag, else the saved decision in the SESSION's agent dir.
 * N6/N7: a reload under trust records whether it found gated project content, synchronously and against the loader's
 * own agent dir, which decides whether a root `.mcp.json` is loaded. Leaving Full access rebuilds the session only
 * when that record (or the folder now) says there is project content to unload.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { startupProjectTrusted } from "../../../src/core/project-trust.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";

let scratch: string;
let sessionAgentDir: string;
let processAgentDir: string;
let project: string;

beforeEach(() => {
	scratch = realpathSync(mkdtempSync(join(tmpdir(), "trust-startup-probe-")));
	sessionAgentDir = join(scratch, "session-agent");
	processAgentDir = join(scratch, "process-agent");
	project = join(scratch, "home", "repo");
	for (const dir of [sessionAgentDir, processAgentDir, project]) mkdirSync(dir, { recursive: true });
	vi.stubEnv("HOME", join(scratch, "home"));
	vi.stubEnv("SENPI_CODING_AGENT_DIR", processAgentDir);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(scratch, { recursive: true, force: true });
});

describe("N5: startupProjectTrusted", () => {
	it("a launch flag wins over the saved decision, both ways", async () => {
		await new ProjectTrustStore(sessionAgentDir).set(project, true);
		expect(startupProjectTrusted(false, project, sessionAgentDir)).toBe(false);
		await new ProjectTrustStore(sessionAgentDir).set(project, false);
		expect(startupProjectTrusted(true, project, sessionAgentDir)).toBe(true);
	});

	it("without a flag it reads the saved decision in the given agent dir, never the process default", async () => {
		expect(startupProjectTrusted(undefined, project, sessionAgentDir)).toBe(false);
		await new ProjectTrustStore(processAgentDir).set(project, true);
		expect(startupProjectTrusted(undefined, project, sessionAgentDir)).toBe(false);
		await new ProjectTrustStore(sessionAgentDir).set(project, true);
		expect(startupProjectTrusted(undefined, project, sessionAgentDir)).toBe(true);
	});
});

async function loadedProjectContentAfterReload(): Promise<boolean> {
	const loader = new DefaultResourceLoader({
		cwd: project,
		agentDir: sessionAgentDir,
		settingsManager: SettingsManager.create(project, sessionAgentDir, { projectTrusted: true }),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	return loader.hasLoadedProjectContent();
}

describe("N6/N7: the reload probe for loaded project content", () => {
	it("N6: a trusted reload of a folder with gated content records it", async () => {
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(join(project, CONFIG_DIR_NAME, "settings.json"), "{}\n");
		expect(await loadedProjectContentAfterReload()).toBe(true);
	});

	it("N6 control: a trusted reload of a folder with nothing gated records nothing", async () => {
		expect(await loadedProjectContentAfterReload()).toBe(false);
	});

	it("N7: a root .mcp.json counts when the loader's own agent dir imports Claude MCP configs", async () => {
		writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
		writeFileSync(join(sessionAgentDir, "mcp.json"), JSON.stringify({ settings: { importConfigs: ["claude"] } }));
		expect(await loadedProjectContentAfterReload()).toBe(true);
	});

	it("N7 control: the process default agent dir importing Claude configs does not make it count", async () => {
		writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
		writeFileSync(join(processAgentDir, "mcp.json"), JSON.stringify({ settings: { importConfigs: ["claude"] } }));
		expect(await loadedProjectContentAfterReload()).toBe(false);
	});
});
