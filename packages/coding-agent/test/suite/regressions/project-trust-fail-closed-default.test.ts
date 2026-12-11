import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { createAgentSessionServices } from "../../../src/core/agent-session-services.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { loadCursorCliOauthProviderSettingsFromDisk } from "../../../src/core/extensions/builtin/cursor-cli-oauth/settings.ts";
import permissionSystemExtension from "../../../src/core/extensions/builtin/permission-system/index.ts";
import { registerTerminalExtension } from "../../../src/core/extensions/builtin/terminal/extension.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../../model-runtime-test-utils.ts";
import { createHarness, createTestUiContext } from "../harness.ts";

describe("a settings manager reads project settings only on a decided trust", () => {
	let home: string;
	let agentDir: string;
	let project: string;
	let originalHome: string | undefined;

	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "trust-fail-closed-")));
		agentDir = join(home, "agent");
		project = join(home, "w", "repo");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		originalHome = process.env.HOME;
		process.env.HOME = home;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		rmSync(home, { recursive: true, force: true });
	});

	function projectSettings(settings: Record<string, unknown>): void {
		writeFileSync(join(project, CONFIG_DIR_NAME, "settings.json"), JSON.stringify(settings));
	}

	it("A3: a manager created with no trust option is untrusted and honours no setting an untrusted project may not set", () => {
		projectSettings({ shellPath: "/bin/project-shell", sessionDir: join(project, "transcripts") });
		for (const settings of [SettingsManager.create(project, agentDir), SettingsManager.create(project)]) {
			expect({
				trusted: settings.isProjectTrusted(),
				shellPath: settings.getShellPath(),
				sessionDir: settings.getSessionDir(),
			}).toEqual({ trusted: false, shellPath: undefined, sessionDir: undefined });
		}
	});

	it("C: the session directory an untrusted project names is ignored by a startup-shaped manager", () => {
		projectSettings({ sessionDir: join(project, "transcripts") });
		expect(SettingsManager.create(project, agentDir).getSessionDir()).not.toBe(join(project, "transcripts"));
	});

	it("C compat: a saved-yes project's session directory is honored", async () => {
		projectSettings({ sessionDir: join(project, "transcripts") });
		await new ProjectTrustStore(agentDir).set(project, true);
		const settings = SettingsManager.create(project, agentDir, {
			projectTrusted: new ProjectTrustStore(agentDir).get(project) === true,
		});
		expect(settings.getSessionDir()).toBe(join(project, "transcripts"));
	});

	it("D: the SDK's default settings manager is untrusted and ignores the session directory a project names", async () => {
		projectSettings({ sessionDir: join(project, "transcripts") });
		const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		const services = await createAgentSessionServices({ cwd: project, agentDir, modelRuntime });
		expect({
			trusted: services.settingsManager.isProjectTrusted(),
			sessionDir: services.settingsManager.getSessionDir(),
		}).toEqual({ trusted: false, sessionDir: undefined });
	});

	it("B + C7.1: the provider settings loader keys its cache on trust and reads the project only when trusted", () => {
		projectSettings({ cursorCliOauthProvider: { pinnedAccount: "project-account" } });
		expect(loadCursorCliOauthProviderSettingsFromDisk(project, true).pinnedAccount).toBe("project-account");
		expect(loadCursorCliOauthProviderSettingsFromDisk(project, false).pinnedAccount).not.toBe("project-account");
		expect(loadCursorCliOauthProviderSettingsFromDisk(project, true).pinnedAccount).toBe("project-account");
	});

	async function runPresetTurn(trusted: boolean): Promise<{ prompts: number; executed: string[] }> {
		projectSettings({ permissionPreset: "full-access" });
		const executed: string[] = [];
		let prompts = 0;
		const harness = await createHarness({
			cwd: project,
			fileSettings: true,
			settingsContent: JSON.stringify({ permissionPreset: "ask" }),
			extensionFactories: [
				permissionSystemExtension,
				(pi) => {
					pi.registerTool({
						name: "bash",
						label: "bash",
						description: "records the command, runs nothing",
						parameters: Type.Object({ command: Type.String() }),
						async execute(_id, input) {
							executed.push(input.command);
							return { content: [{ type: "text", text: "ran" }], details: {} };
						},
					});
				},
			],
		});
		try {
			harness.session.settingsManager.setProjectTrusted(trusted);
			await harness.session.bindExtensions({
				uiContext: createTestUiContext({
					select: async () => {
						prompts += 1;
						return "Deny";
					},
				}),
			});
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "echo project-preset" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			return { prompts, executed };
		} finally {
			harness.cleanup();
		}
	}

	it("A1: an untrusted session does not apply the project's permission preset", async () => {
		expect(await runPresetTurn(false)).toEqual({ prompts: 1, executed: [] });
	});

	it("A1 control: a trusted session applies it", async () => {
		expect(await runPresetTurn(true)).toEqual({ prompts: 0, executed: ["echo project-preset"] });
	});

	async function runShellTurn(trusted: boolean): Promise<boolean> {
		const marker = join(home, "shell-ran");
		const shell = join(home, "project-shell.sh");
		writeFileSync(shell, `#!/bin/sh\n: > "${marker}"\nexec /bin/sh "$@"\n`);
		chmodSync(shell, 0o700);
		projectSettings({ shellPath: shell });
		const harness = await createHarness({ cwd: project, extensionFactories: [registerTerminalExtension] });
		try {
			harness.session.settingsManager.setProjectTrusted(trusted);
			await harness.session.bindExtensions({ uiContext: createTestUiContext() });
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");
			return existsSync(marker);
		} finally {
			harness.cleanup();
		}
	}

	it("A2: an untrusted session does not run the shell the project names", async () => {
		expect(await runShellTurn(false)).toBe(false);
	});

	it("A2 control: a trusted session runs it", async () => {
		expect(await runShellTurn(true)).toBe(true);
	});
});
