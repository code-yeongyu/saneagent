import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { contextHost } from "./rpc-session-context-support.ts";

// omo#15455: an embedder starts one daemon for a separate assistant identity and opens its sessions over RPC.
// `contextFiles.agentDirOnly` in that agent dir's settings, or `<PREFIX>_CONTEXT_FILES_AGENT_DIR_ONLY` in the
// daemon's environment, must reach every session the daemon hosts: the agent dir's AGENTS.md arrives, nothing
// from the home directory does (neither the ancestor walk nor the rules builtin's user-home sources). Guards
// the public settings and environment contract on the real multi-session registry and runtime factory.
const homes: string[] = [];

function home(): { home: string; workspace: string } {
	const dir = join(realpathSync.native(mkdtempSync(join(tmpdir(), "senpi-omo15455-host-"))), "home");
	homes.push(dirname(dir));
	const workspace = join(dir, "workspace");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(dir, "AGENTS.md"), "MARKER_HOME_FILE");
	mkdirSync(join(dir, ".config", "opencode"), { recursive: true });
	writeFileSync(join(dir, ".config", "opencode", "AGENTS.md"), "MARKER_HOME_RULE");
	vi.stubEnv("HOME", dir);
	vi.stubEnv("USERPROFILE", dir);
	return { home: dir, workspace };
}

async function hostedPrompt(globalSettings: Record<string, unknown>): Promise<string> {
	const { workspace } = home();
	const faux = fauxProvider();
	faux.setResponses([fauxAssistantMessage("done")]);
	await using host = await contextHost({ contextFiles: true, faux, globalSettings });
	writeFileSync(join(host.agentDir, "AGENTS.md"), "MARKER_AGENT_FILE");
	const opened = await host.open("conn", { cwd: workspace });
	const sessionId = String(opened.sessionId);
	await host.prompt("conn", sessionId, "hello");
	return host.systemPrompt(sessionId);
}

afterEach(() => {
	vi.unstubAllEnvs();
	while (homes.length > 0) rmSync(homes.pop() ?? "", { recursive: true, force: true });
});

it("hands a hosted session the home directory's instructions by default", async () => {
	const prompt = await hostedPrompt({});

	expect(prompt).toContain("MARKER_AGENT_FILE");
	expect(prompt).toContain("MARKER_HOME_FILE");
	expect(prompt).toContain("MARKER_HOME_RULE");
}, 120_000);

it("keeps every home instruction out of a hosted session with agentDirOnly in the agent dir's settings", async () => {
	const prompt = await hostedPrompt({ contextFiles: { agentDirOnly: true } });

	expect(prompt).toContain("MARKER_AGENT_FILE");
	expect(prompt).not.toContain("MARKER_HOME_FILE");
	expect(prompt).not.toContain("MARKER_HOME_RULE");
}, 120_000);

it("keeps every home instruction out of a hosted session with the switch in the daemon's environment", async () => {
	vi.stubEnv("SENPI_CONTEXT_FILES_AGENT_DIR_ONLY", "1");

	const prompt = await hostedPrompt({});

	expect(prompt).toContain("MARKER_AGENT_FILE");
	expect(prompt).not.toContain("MARKER_HOME_FILE");
	expect(prompt).not.toContain("MARKER_HOME_RULE");
}, 120_000);
