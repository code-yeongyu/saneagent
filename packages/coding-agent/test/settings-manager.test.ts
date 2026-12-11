import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "../src/config.ts";
import {
	excludeRoutineOnlySettingsChanges,
	refreshSettingsContentSnapshots,
} from "../src/core/extensions/builtin/config-reload/routine-settings.ts";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../src/core/http-dispatcher.ts";
import {
	__resetSelfWriteTrackerForTests,
	__setSelfWriteTrackerClockForTests,
	DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
	DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS,
	getInMemorySettingsPath,
	getSettingsPath,
	InMemorySettingsStorage,
	SettingsManager,
	wasSelfWrite,
} from "../src/core/settings-manager.ts";

describe("SettingsManager", () => {
	it("isolates changelog seen versions by source and persists them", async () => {
		const manager = SettingsManager.inMemory({ lastChangelogVersion: "1.0.0" }, { projectTrusted: true });
		expect(manager.getChangelogSeen("engine")).toBe("1.0.0");
		expect(manager.getChangelogSeen("omo")).toBeUndefined();
		manager.setChangelogSeen("omo", "5.0.0-beta.2");
		await manager.flush();
		expect(manager.getChangelogSeen("engine")).toBe("1.0.0");
		expect(manager.getChangelogSeen("omo")).toBe("5.0.0-beta.2");
	});
	it("bridges SENPI terminal capability overrides, with PI fallback", () => {
		const previous = {
			SENPI_HYPERLINKS: process.env.SENPI_HYPERLINKS,
			PI_HYPERLINKS: process.env.PI_HYPERLINKS,
		};
		try {
			process.env.SENPI_HYPERLINKS = "0";
			process.env.PI_HYPERLINKS = "1";
			const manager = SettingsManager.inMemory({}, { projectTrusted: true });
			expect(manager.getTerminalCapabilityOverrides().hyperlinks).toBe(false);

			delete process.env.SENPI_HYPERLINKS;
			expect(manager.getTerminalCapabilityOverrides().hyperlinks).toBe(true);
		} finally {
			if (previous.SENPI_HYPERLINKS === undefined) delete process.env.SENPI_HYPERLINKS;
			else process.env.SENPI_HYPERLINKS = previous.SENPI_HYPERLINKS;
			if (previous.PI_HYPERLINKS === undefined) delete process.env.PI_HYPERLINKS;
			else process.env.PI_HYPERLINKS = previous.PI_HYPERLINKS;
		}
	});

	// A fresh mkdtemp root per test (senpi#6246): a fixed, predictable path let a stale or shared root decide where
	// project settings were written.
	let testDir = "";
	let agentDir = "";
	let projectDir = "";

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "senpi-settings-"));
		agentDir = join(testDir, "agent");
		projectDir = join(testDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	describe("JSONC settings sources", () => {
		it("loads comments and trailing commas without treating comment markers inside strings as syntax", () => {
			writeFileSync(
				join(agentDir, "settings.jsonc"),
				`{
					// line comment
					"theme": "dark",
					"shellCommandPrefix": "echo // literal /* text */",
					/* block comment */
					"favoriteModels": ["openai/gpt-5.5",],
				}`,
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getTheme()).toBe("dark");
			expect(manager.getShellCommandPrefix()).toBe("echo // literal /* text */");
			expect(manager.getFavoriteModels()).toEqual(["openai/gpt-5.5"]);
		});

		it("prefers settings.jsonc when both settings formats exist", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "light" }));
			writeFileSync(join(agentDir, "settings.jsonc"), '{ "theme": "dark", }');

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getTheme()).toBe("dark");
			expect(manager.getSelectedSettingsSources()).toContainEqual({
				path: join(agentDir, "settings.jsonc"),
				format: "jsonc",
				reason: "explicit-jsonc",
				scope: "global",
			});
		});

		it("keeps settings.json as the source when it is the only settings file", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "light" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getTheme()).toBe("light");
			expect(manager.getSelectedSettingsSources()).toContainEqual({
				path: join(agentDir, "settings.json"),
				format: "json",
				reason: "json-only",
				scope: "global",
			});
		});

		it("writes back to the loaded JSONC path without creating settings.json", async () => {
			const jsoncPath = join(agentDir, "settings.jsonc");
			writeFileSync(jsoncPath, '{ "theme": "dark", }');
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			manager.setDefaultModel("gpt-5.5");
			await manager.flush();

			expect(existsSync(join(agentDir, "settings.json"))).toBe(false);
			expect(JSON.parse(readFileSync(jsoncPath, "utf-8"))).toMatchObject({
				theme: "dark",
				defaultModel: "gpt-5.5",
			});
		});

		it("reselects JSONC on reload and keeps later writes on that path", async () => {
			const jsonPath = join(agentDir, "settings.json");
			const jsoncPath = join(agentDir, "settings.jsonc");
			writeFileSync(jsonPath, JSON.stringify({ theme: "light" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			writeFileSync(jsoncPath, '{ "theme": "dark", }');

			await manager.reload();
			manager.setDefaultModel("gpt-5.5");
			await manager.flush();

			expect(manager.getTheme()).toBe("dark");
			expect(JSON.parse(readFileSync(jsonPath, "utf-8"))).toEqual({ theme: "light" });
			expect(JSON.parse(readFileSync(jsoncPath, "utf-8"))).toMatchObject({ defaultModel: "gpt-5.5" });
		});
	});

	// A save writes only the fields this session modified; every other field keeps the file's current value, so an
	// external edit made after startup survives a save of an unrelated setting (global and project scope alike).
	describe("preserves externally added settings", () => {
		it.each([
			{
				name: "keeps an externally added enabledModels when the thinking level changes",
				scope: "global",
				initial: { theme: "dark", defaultModel: "claude-sonnet" },
				external: { enabledModels: ["claude-opus-4-5", "gpt-5.2-codex"] },
				change: (manager: SettingsManager) => manager.setDefaultThinkingLevel("high"),
				saved: {
					enabledModels: ["claude-opus-4-5", "gpt-5.2-codex"],
					defaultThinkingLevel: "high",
					theme: "dark",
					defaultModel: "claude-sonnet",
				},
			},
			{
				name: "keeps externally added custom settings when the theme changes",
				scope: "global",
				initial: { defaultModel: "claude-sonnet" },
				external: { shellPath: "/bin/zsh", extensions: ["/path/to/extension.ts"] },
				change: (manager: SettingsManager) => manager.setTheme("light"),
				saved: { shellPath: "/bin/zsh", extensions: ["/path/to/extension.ts"], theme: "light" },
			},
			{
				name: "keeps an externally emptied packages array when the theme changes",
				scope: "global",
				initial: { theme: "dark", packages: ["npm:pi-mcp-adapter"] },
				external: { packages: [] },
				change: (manager: SettingsManager) => manager.setTheme("light"),
				saved: { packages: [], theme: "light" },
			},
			{
				name: "keeps an externally replaced extensions array when the thinking level changes",
				scope: "global",
				initial: { theme: "dark", extensions: ["/old/extension.ts"] },
				external: { extensions: ["/new/extension.ts"] },
				change: (manager: SettingsManager) => manager.setDefaultThinkingLevel("high"),
				saved: { extensions: ["/new/extension.ts"] },
			},
			{
				name: "lets an in-memory change win over an external edit of the same key",
				scope: "global",
				initial: { theme: "dark" },
				external: { defaultThinkingLevel: "low" },
				change: (manager: SettingsManager) => manager.setDefaultThinkingLevel("high"),
				saved: { defaultThinkingLevel: "high" },
			},
			{
				name: "keeps an external project edit when an unrelated project field changes",
				scope: "project",
				initial: { extensions: ["./old-extension.ts"], prompts: ["./old-prompt.md"] },
				external: { prompts: ["./new-prompt.md"] },
				change: (manager: SettingsManager) => manager.setProjectExtensionPaths(["./updated-extension.ts"]),
				saved: { prompts: ["./new-prompt.md"], extensions: ["./updated-extension.ts"] },
			},
			{
				name: "lets an in-memory project change win over an external edit of the same field",
				scope: "project",
				initial: { extensions: ["./initial-extension.ts"] },
				external: { extensions: ["./external-extension.ts"] },
				change: (manager: SettingsManager) => manager.setProjectExtensionPaths(["./in-memory-extension.ts"]),
				saved: { extensions: ["./in-memory-extension.ts"] },
			},
		])("$name", async ({ scope, initial, external, change, saved }) => {
			const settingsPath =
				scope === "global" ? join(agentDir, "settings.json") : join(projectDir, CONFIG_DIR_NAME, "settings.json");
			writeFileSync(settingsPath, JSON.stringify(initial));
			const manager = SettingsManager.create(projectDir, agentDir);

			const edited = { ...JSON.parse(readFileSync(settingsPath, "utf-8")), ...external };
			writeFileSync(settingsPath, JSON.stringify(edited, null, 2));
			change(manager);
			await manager.flush();

			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toMatchObject(saved);
		});
	});

	describe("deviceId", () => {
		it("creates one global device ID and reuses it in later processes", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			writeFileSync(
				join(projectDir, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({ deviceId: "project-device" }),
			);
			const first = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			const deviceId = first.getOrCreateDeviceId();
			await first.flush();

			expect(deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
			expect(first.getOrCreateDeviceId()).toBe(deviceId);
			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getOrCreateDeviceId()).toBe(
				deviceId,
			);
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ theme: "dark", deviceId });
		});

		// senpi#5107: Sign in with ChatGPT needs a v4 UUID; a hand-edited or corrupt id is replaced, not kept.
		it.each(["not-a-uuid", "00000000-0000-1000-8000-000000000000", ""])(
			"replaces a stored device ID %j that is not a v4 UUID",
			async (stored) => {
				const settingsPath = join(agentDir, "settings.json");
				writeFileSync(settingsPath, JSON.stringify({ deviceId: stored }));
				const manager = SettingsManager.create(projectDir, agentDir);

				const deviceId = manager.getOrCreateDeviceId();
				await manager.flush();

				expect(deviceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
				expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({ deviceId });
				expect(SettingsManager.create(projectDir, agentDir).getOrCreateDeviceId()).toBe(deviceId);
			},
		);
	});

	describe("packages migration", () => {
		it("should keep local-only extensions in extensions array", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					extensions: ["/local/ext.ts", "./relative/ext.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getPackages()).toEqual([]);
			expect(manager.getExtensionPaths()).toEqual(["/local/ext.ts", "./relative/ext.ts"]);
		});

		it("should handle packages with filtering objects", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					packages: [
						"npm:simple-pkg",
						{
							source: "npm:shitty-extensions",
							extensions: ["extensions/oracle.ts"],
							skills: [],
						},
					],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			const packages = manager.getPackages();
			expect(packages).toHaveLength(2);
			expect(packages[0]).toBe("npm:simple-pkg");
			expect(packages[1]).toEqual({
				source: "npm:shitty-extensions",
				extensions: ["extensions/oracle.ts"],
				skills: [],
			});
		});
	});

	describe("reload", () => {
		it("should default steering mode to all when unset", () => {
			// given
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			// when
			const steeringMode = manager.getSteeringMode();

			// then
			expect(steeringMode).toBe("all");
		});

		it("should reload global settings from disk", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					extensions: ["/before.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "light",
					extensions: ["/after.ts"],
					defaultModel: "claude-sonnet",
				}),
			);

			await manager.reload();

			expect(manager.getTheme()).toBe("light");
			expect(manager.getExtensionPaths()).toEqual(["/after.ts"]);
			expect(manager.getDefaultModel()).toBe("claude-sonnet");
		});

		it("should keep previous settings and report the file path when the file is invalid", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			writeFileSync(settingsPath, "{ invalid json");
			await manager.reload();

			expect(manager.getTheme()).toBe("dark");
			expect(manager.drainErrors()).toMatchObject([{ scope: "global", path: settingsPath }]);
		});
	});

	describe("theme setting", () => {
		it("stores slash-separated automatic theme settings separately from fixed theme names", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "light/dark" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getTheme()).toBeUndefined();
			expect(manager.getThemeSetting()).toBe("light/dark");

			manager.setTheme("solarized-light/tokyo-night");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.theme).toBe("solarized-light/tokyo-night");
		});
	});

	describe("error tracking", () => {
		it("should collect and clear load errors via drainErrors", () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			const projectSettingsPath = join(projectDir, CONFIG_DIR_NAME, "settings.json");
			writeFileSync(globalSettingsPath, "{ invalid global json");
			writeFileSync(projectSettingsPath, "{ invalid project json");

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			const errors = manager.drainErrors();

			expect(errors).toHaveLength(2);
			expect(errors).toMatchObject([
				{ scope: "global", path: globalSettingsPath },
				{ scope: "project", path: projectSettingsPath },
			]);
			expect(manager.drainErrors()).toEqual([]);
		});
	});

	describe("retry", () => {
		it("should leave provider timeout unset by default", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ theme: "dark" }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			const thenRetrySettings = whenManager.getProviderRetrySettings();

			expect(thenRetrySettings.timeoutMs).toBeUndefined();
		});

		it("should preserve explicit provider timeout", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ retry: { provider: { timeoutMs: 12_345 } } }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			const thenRetrySettings = whenManager.getProviderRetrySettings();

			expect(thenRetrySettings.timeoutMs).toBe(12_345);
		});

		it("should default the provider stream retry timeout to 30s", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ theme: "dark" }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getProviderStreamRetryTimeoutMs()).toBe(30_000);
		});

		it("should prefer retry.provider.streamRetryTimeoutMs", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ retry: { provider: { streamRetryTimeoutMs: 45_000 } } }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getProviderStreamRetryTimeoutMs()).toBe(45_000);
		});

		it("should disable the provider stream retry cap when streamRetryTimeoutMs is 0", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ retry: { provider: { streamRetryTimeoutMs: 0 } } }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getProviderStreamRetryTimeoutMs()).toBeUndefined();
		});

		it("should default the agent stream idle timeout to httpIdleTimeoutMs", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ theme: "dark" }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamIdleTimeoutMs()).toBe(300_000);
		});

		it("should follow a custom httpIdleTimeoutMs for the agent stream idle timeout", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ httpIdleTimeoutMs: 60_000 }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamIdleTimeoutMs()).toBe(60_000);
		});

		it("should disable the agent stream idle timeout when httpIdleTimeoutMs is 0", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamIdleTimeoutMs()).toBeUndefined();
		});

		it("should prefer retry.provider.timeoutMs for the agent stream idle timeout", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(
				givenSettingsPath,
				JSON.stringify({ httpIdleTimeoutMs: 0, retry: { provider: { timeoutMs: 5_000 } } }),
			);

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamIdleTimeoutMs()).toBe(5_000);
		});

		it("should default retry.maxRetries to the shipped turn budget", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ theme: "dark" }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getRetrySettings().maxRetries).toBe(5);
		});

		it("should prefer an explicit retry.maxRetries over the default", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ retry: { maxRetries: 2 } }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getRetrySettings().maxRetries).toBe(2);
		});

		it("should default the agent stream start timeout to 300s", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ theme: "dark" }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamStartTimeoutMs()).toBe(300_000);
		});

		it("should default the keep-alive-only cap to 15 minutes", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamKeepAliveTimeoutMs()).toBe(900_000);
		});

		it.each([
			[120_000, 120_000],
			[0, undefined],
		])("should read retry.provider.keepAliveTimeoutMs %s as a cap of %s", (configured, expected) => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ retry: { provider: { keepAliveTimeoutMs: configured } } }),
			);

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamKeepAliveTimeoutMs()).toBe(expected);
		});

		it.each([
			[undefined, 60_000],
			[30_000, 30_000],
			[0, undefined],
		])("should read retry.provider.transportSilenceTimeoutMs %s as a bound of %s", (configured, expected) => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ retry: { provider: { transportSilenceTimeoutMs: configured } } }),
			);

			const whenManager = SettingsManager.create(projectDir, agentDir);

			expect(whenManager.getAgentTransportSilenceTimeoutMs()).toBe(expected);
		});

		it("should prefer retry.provider.streamStartTimeoutMs for the agent stream start timeout", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ retry: { provider: { streamStartTimeoutMs: 30_000 } } }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamStartTimeoutMs()).toBe(30_000);
		});

		it("should disable the agent stream start timeout when streamStartTimeoutMs is 0", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ retry: { provider: { streamStartTimeoutMs: 0 } } }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamStartTimeoutMs()).toBeUndefined();
		});

		it("should disable the default agent stream start timeout when the idle guard is disabled", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamStartTimeoutMs()).toBeUndefined();
		});

		it("should clamp the default agent stream start timeout to a shorter idle timeout", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(givenSettingsPath, JSON.stringify({ httpIdleTimeoutMs: 60_000 }));

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamStartTimeoutMs()).toBe(60_000);
		});

		it("should keep an explicit agent stream start timeout even above the idle timeout", () => {
			const givenSettingsPath = join(agentDir, "settings.json");
			writeFileSync(
				givenSettingsPath,
				JSON.stringify({ httpIdleTimeoutMs: 60_000, retry: { provider: { streamStartTimeoutMs: 120_000 } } }),
			);

			const whenManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(whenManager.getAgentStreamStartTimeoutMs()).toBe(120_000);
		});
	});

	describe("project trust", () => {
		it("should skip project settings when project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ theme: "project" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.isProjectTrusted()).toBe(false);
			expect(manager.getTheme()).toBe("global");
			expect(manager.getProjectSettings()).toEqual({});
		});

		it("should reload project settings after trust changes to true", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ theme: "project" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			manager.setProjectTrusted(true);

			expect(manager.isProjectTrusted()).toBe(true);
			expect(manager.getTheme()).toBe("project");
		});

		it("should fail project settings writes when project is not trusted", async () => {
			const projectSettingsPath = join(projectDir, CONFIG_DIR_NAME, "settings.json");
			writeFileSync(projectSettingsPath, JSON.stringify({ packages: ["npm:existing"] }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(() => manager.setProjectPackages(["npm:new"])).toThrow(
				"Project is not trusted; refusing to write project settings",
			);
			await manager.flush();

			expect(manager.getProjectSettings()).toEqual({});
			expect(JSON.parse(readFileSync(projectSettingsPath, "utf-8"))).toEqual({ packages: ["npm:existing"] });
		});

		it("should read default project trust from global settings only", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
			writeFileSync(
				join(projectDir, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({ defaultProjectTrust: "never" }),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getDefaultProjectTrust()).toBe("always");
		});

		it("should default invalid project trust settings to ask", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "sometimes" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getDefaultProjectTrust()).toBe("ask");
		});

		it("should read a non-negative historical image limit", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ images: { maxHistoricalImages: 2 } }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getMaxHistoricalImages()).toBe(2);
		});

		it("should ignore invalid historical image limits", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ images: { maxHistoricalImages: -1 } }));
			const negative = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(negative.getMaxHistoricalImages()).toBeUndefined();

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ images: { maxHistoricalImages: 1.5 } }));
			const fractional = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(fractional.getMaxHistoricalImages()).toBeUndefined();
		});
	});

	describe("project settings directory creation", () => {
		it("should not create project config folder when only reading project settings", () => {
			// Create agent dir with global settings, but NO project config folder
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the project config folder that beforeEach created
			rmSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });

			// Create SettingsManager (reads both global and project settings)
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			// Project config folder should NOT have been created just from reading
			expect(existsSync(join(projectDir, CONFIG_DIR_NAME))).toBe(false);

			// Settings should still be loaded from global
			expect(manager.getTheme()).toBe("dark");
		});

		it("should create project config folder when writing project settings", async () => {
			// Create agent dir with global settings, but NO project config folder
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the project config folder that beforeEach created
			rmSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			// Project config folder should NOT exist yet
			expect(existsSync(join(projectDir, CONFIG_DIR_NAME))).toBe(false);

			// Write a project-specific setting
			manager.setProjectPackages([{ source: "npm:test-pkg" }]);
			await manager.flush();

			// Now project config folder should exist
			expect(existsSync(join(projectDir, CONFIG_DIR_NAME))).toBe(true);

			// And settings file should be created
			expect(existsSync(join(projectDir, CONFIG_DIR_NAME, "settings.json"))).toBe(true);
		});
	});

	describe("retry settings", () => {
		it("defaults and overrides agent retry delay cap", () => {
			expect(SettingsManager.inMemory({}, { projectTrusted: true }).getRetrySettings()).toEqual({
				enabled: true,
				// Derived from the shipped senpi-default retry profile's turn budget, not a
				// second hard-coded default: the one `retry.maxRetries` key must mean the same
				// budget on every consumer.
				maxRetries: 5,
				baseDelayMs: 2000,
				maxAgentDelayMs: 60000,
			});
			expect(
				SettingsManager.inMemory(
					{
						retry: { enabled: true, maxRetries: 10, baseDelayMs: 500, maxAgentDelayMs: 5000 },
					},
					{ projectTrusted: true },
				).getRetrySettings(),
			).toEqual({ enabled: true, maxRetries: 10, baseDelayMs: 500, maxAgentDelayMs: 5000 });
		});
	});

	describe("httpIdleTimeoutMs", () => {
		it("should default to 5 minutes", () => {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		});

		it("should use merged global and project settings", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 300000 }));
			writeFileSync(join(projectDir, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getHttpIdleTimeoutMs()).toBe(0);
		});

		it("should reject invalid timeout values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: -1 }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(() => manager.getHttpIdleTimeoutMs()).toThrow("Invalid httpIdleTimeoutMs setting");
		});
	});

	describe("session_shutdown handler budget", () => {
		it("defaults to a 2s warning and a 10s hard cap", () => {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getSessionShutdownHandlerWarnMs()).toBe(DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS);
			expect(manager.getSessionShutdownHandlerTimeoutMs()).toBe(DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);
			expect(DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS).toBe(2000);
			expect(DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS).toBe(10000);
		});

		it("uses merged global and project settings", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ sessionShutdownHandlerWarnMs: 500, sessionShutdownHandlerTimeoutMs: 5000 }),
			);
			writeFileSync(
				join(projectDir, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({ sessionShutdownHandlerTimeoutMs: 0 }),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getSessionShutdownHandlerWarnMs()).toBe(500);
			expect(manager.getSessionShutdownHandlerTimeoutMs()).toBe(0);
		});

		it("persists both thresholds through their setters", async () => {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			manager.setSessionShutdownHandlerWarnMs(750);
			manager.setSessionShutdownHandlerTimeoutMs(4500);
			await manager.flush();

			expect(manager.getSessionShutdownHandlerWarnMs()).toBe(750);
			expect(manager.getSessionShutdownHandlerTimeoutMs()).toBe(4500);
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.sessionShutdownHandlerWarnMs).toBe(750);
			expect(savedSettings.sessionShutdownHandlerTimeoutMs).toBe(4500);
		});

		it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s from a settings file", (invalidValue) => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					sessionShutdownHandlerWarnMs: invalidValue,
					sessionShutdownHandlerTimeoutMs: invalidValue,
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(() => manager.getSessionShutdownHandlerWarnMs()).toThrow(
				"Invalid sessionShutdownHandlerWarnMs setting",
			);
			expect(() => manager.getSessionShutdownHandlerTimeoutMs()).toThrow(
				"Invalid sessionShutdownHandlerTimeoutMs setting",
			);
		});

		it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s from the setters", (invalidValue) => {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(() => manager.setSessionShutdownHandlerWarnMs(invalidValue)).toThrow(
				"Invalid sessionShutdownHandlerWarnMs setting",
			);
			expect(() => manager.setSessionShutdownHandlerTimeoutMs(invalidValue)).toThrow(
				"Invalid sessionShutdownHandlerTimeoutMs setting",
			);
		});
	});

	describe("externalEditor", () => {
		const originalVisual = process.env.VISUAL;
		const originalEditor = process.env.EDITOR;
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

		function setEditorEnv(visual?: string, editor?: string): void {
			if (visual === undefined) delete process.env.VISUAL;
			else process.env.VISUAL = visual;
			if (editor === undefined) delete process.env.EDITOR;
			else process.env.EDITOR = editor;
		}

		afterEach(() => {
			setEditorEnv(originalVisual, originalEditor);
			if (originalPlatform) {
				Object.defineProperty(process, "platform", originalPlatform);
			}
		});

		it("should resolve editor commands by precedence", () => {
			setEditorEnv("vim", "nano");
			expect(
				SettingsManager.inMemory(
					{ externalEditor: "code --wait" },
					{ projectTrusted: true },
				).getExternalEditorCommand(),
			).toBe("code --wait");
			expect(SettingsManager.inMemory({}, { projectTrusted: true }).getExternalEditorCommand()).toBe("vim");

			setEditorEnv(undefined, "emacs");
			expect(SettingsManager.inMemory({}, { projectTrusted: true }).getExternalEditorCommand()).toBe("emacs");
		});

		it("should fall back to platform defaults", () => {
			setEditorEnv();
			Object.defineProperty(process, "platform", { value: "win32" });
			expect(SettingsManager.inMemory({}, { projectTrusted: true }).getExternalEditorCommand()).toBe("notepad");

			Object.defineProperty(process, "platform", { value: "darwin" });
			expect(SettingsManager.inMemory({}, { projectTrusted: true }).getExternalEditorCommand()).toBe("nano");

			Object.defineProperty(process, "platform", { value: "linux" });
			expect(SettingsManager.inMemory({}, { projectTrusted: true }).getExternalEditorCommand()).toBe("nano");
		});
	});

	describe("TUI mode", () => {
		it("defaults to regular and persists fullscreen mode", async () => {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getTuiMode()).toBe("regular");

			manager.setTuiMode("fullscreen");
			await manager.flush();

			expect(manager.getTuiMode()).toBe("fullscreen");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.tuiMode).toBe("fullscreen");
		});

		it("falls back to regular for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode: "other" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getTuiMode()).toBe("regular");
		});

		it("does not recognize the old uiMode setting", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ uiMode: "fullscreen" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getTuiMode()).toBe("regular");
		});
	});

	it("validates and persists fullscreen settings", async () => {
		const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
		expect(manager.getFullscreenExitOutput()).toBe("transcript");
		expect(manager.getFullscreenScrollbar()).toBe("auto");
		expect(manager.getFullscreenCopyOnSelect()).toBe(true);

		manager.setFullscreenExitOutput("resume-hint");
		manager.setFullscreenScrollbar("hidden");
		manager.setFullscreenCopyOnSelect(false);
		await manager.flush();
		const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
		expect(savedSettings.fullscreenExitOutput).toBe("resume-hint");
		expect(savedSettings.fullscreenScrollbar).toBe("hidden");
		expect(savedSettings.fullscreenCopyOnSelect).toBe(false);

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ fullscreenExitOutput: "nothing", fullscreenScrollbar: "sometimes" }),
		);
		const reloadedManager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
		expect(reloadedManager.getFullscreenExitOutput()).toBe("transcript");
		expect(reloadedManager.getFullscreenScrollbar()).toBe("auto");
		expect(reloadedManager.getFullscreenCopyOnSelect()).toBe(true);
	});

	// #9758: wheel scrolling defaults to auto, persists line counts, and ignores invalid values.
	it("persists fullscreen wheel scroll lines", async () => {
		const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
		expect(manager.getFullscreenWheelScrollLines()).toBe("auto");

		manager.setFullscreenWheelScrollLines(3);
		await manager.flush();
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).fullscreenWheelScrollLines).toBe(3);

		for (const [value, expected] of [
			[7.9, 7],
			[0, 1],
			[1000, 100],
			["fast", "auto"],
			[null, "auto"],
		] as const) {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ fullscreenWheelScrollLines: value }));
			expect(
				SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getFullscreenWheelScrollLines(),
			).toBe(expected);
		}
	});

	describe("outputPad", () => {
		it("should default to 1 and persist binary values", async () => {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getOutputPad()).toBe(1);

			manager.setOutputPad(0);
			await manager.flush();

			expect(manager.getOutputPad()).toBe(0);
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.outputPad).toBe(0);
		});

		it("should treat unsupported outputPad values as default padding", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ outputPad: 2 }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getOutputPad()).toBe(1);
		});
	});

	describe("smooth streaming", () => {
		it("defaults smooth streaming on at 60 fps", () => {
			// Given
			const manager = SettingsManager.inMemory({}, { projectTrusted: true });

			// When / Then
			expect(manager.getSmoothStreaming()).toBe(true);
			expect(manager.getSmoothStreamingFps()).toBe(60);
		});

		it.each([
			[29, 30],
			[30, 30],
			[90, 90],
			[120, 120],
			[121, 120],
		] as const)("clamps configured streaming fps %s to %s", (configuredFps, expectedFps) => {
			// Given
			const manager = SettingsManager.inMemory({ smoothStreamingFps: configuredFps }, { projectTrusted: true });

			// When
			const fps = manager.getSmoothStreamingFps();

			// Then
			expect(fps).toBe(expectedFps);
		});

		it("persists smooth streaming settings", async () => {
			// Given
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			// When
			manager.setSmoothStreaming(false);
			manager.setSmoothStreamingFps(90);
			await manager.flush();

			// Then
			expect(manager.getSmoothStreaming()).toBe(false);
			expect(manager.getSmoothStreamingFps()).toBe(90);
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.smoothStreaming).toBe(false);
			expect(savedSettings.smoothStreamingFps).toBe(90);
		});
	});
	describe("markdown.mermaid", () => {
		it("defaults to streaming and persists rendering modes", async () => {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getMermaidRenderingMode()).toBe("streaming");

			manager.setMermaidRenderingMode("final");
			await manager.flush();

			expect(manager.getMermaidRenderingMode()).toBe("final");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.markdown.mermaid).toBe("final");
		});

		it("falls back to streaming for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ markdown: { mermaid: "sometimes" } }));

			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getMermaidRenderingMode()).toBe(
				"streaming",
			);
		});
	});
	describe("shellCommandPrefix", () => {
		it("should load shellCommandPrefix from settings", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getShellCommandPrefix()).toBe("shopt -s expand_aliases");
		});

		it("should return undefined when shellCommandPrefix is not set", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getShellCommandPrefix()).toBeUndefined();
		});

		it("should preserve shellCommandPrefix when saving unrelated settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			manager.setTheme("light");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellCommandPrefix).toBe("shopt -s expand_aliases");
			expect(savedSettings.theme).toBe("light");
		});
	});

	describe("defaultTools", () => {
		it("loads global defaults and lets project settings replace them", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "bash"] }));

			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getDefaultTools()).toEqual([
				"read",
				"bash",
			]);

			writeFileSync(join(projectDir, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ defaultTools: ["grep"] }));

			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getDefaultTools()).toEqual([
				"grep",
			]);
		});

		it("preserves an empty tool list", () => {
			expect(SettingsManager.inMemory({ defaultTools: [] }, { projectTrusted: true }).getDefaultTools()).toEqual([]);
			expect(SettingsManager.inMemory({}, { projectTrusted: true }).getDefaultTools()).toBeUndefined();
		});

		it("applies +name and -name to the default selection", () => {
			expect(
				SettingsManager.inMemory(
					{ defaultTools: ["+codemode", "-write"] },
					{ projectTrusted: true },
				).getDefaultTools(),
			).toEqual(["read", "bash", "edit", "grep", "codemode"]);
			expect(
				SettingsManager.inMemory(
					{ defaultTools: ["read", "+grep", "+read"] },
					{ projectTrusted: true },
				).getDefaultTools(),
			).toEqual(["read", "grep"]);
		});

		it("layers project modifiers on top of the global selection", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultTools: ["read", "bash", "+codemode"] }),
			);
			writeFileSync(
				join(projectDir, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({ defaultTools: ["-codemode", "+tool_search"] }),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search"]);

			manager.applyOverrides({ defaultTools: ["+codemode"] });
			expect(manager.getDefaultTools()).toEqual(["read", "bash", "tool_search", "codemode"]);
		});

		it("applies project modifiers to the built-in defaults without a global setting", () => {
			writeFileSync(
				join(projectDir, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({ defaultTools: ["+codemode"] }),
			);

			expect(SettingsManager.create(projectDir, agentDir, { projectTrusted: true }).getDefaultTools()).toEqual([
				"read",
				"bash",
				"edit",
				"write",
				"grep",
				"codemode",
			]);
		});
	});

	describe("getSessionDir", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getSessionDir()).toBeUndefined();
		});

		it("should return global sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/tmp/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getSessionDir()).toBe("/tmp/sessions");
		});

		it("should return project sessionDir, overriding global", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/global/sessions" }));
			writeFileSync(
				join(projectDir, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({ sessionDir: "./sessions" }),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getSessionDir()).toBe("./sessions");
		});

		it("should expand ~ in sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getSessionDir()).toBe(join(homedir(), "sessions"));
		});
	});

	describe("getShellPath", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getShellPath()).toBeUndefined();
		});

		it("should return an absolute shellPath unchanged", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "/bin/zsh" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getShellPath()).toBe("/bin/zsh");
		});

		it("should expand ~ in shellPath", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ shellPath: "~/.local/bin/agent-shell-sandbox" }),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getShellPath()).toBe(join(homedir(), ".local/bin/agent-shell-sandbox"));
		});

		it("should expand a bare ~ in shellPath", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "~" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getShellPath()).toBe(homedir());
		});
	});

	describe("thinking-level and favorites baseline (characterization)", () => {
		it("round-trips defaultThinkingLevel and favoriteModels without touching each other", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ defaultThinkingLevel: "low", favoriteModels: ["a:high"] }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getDefaultThinkingLevel()).toBe("low");
			expect(manager.getFavoriteModels()).toEqual(["a:high"]);

			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			expect(manager.getDefaultThinkingLevel()).toBe("high");
			expect(manager.getFavoriteModels()).toEqual(["a:high"]);
			const saved = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(saved.defaultThinkingLevel).toBe("high");
			expect(saved.favoriteModels).toEqual(["a:high"]);
			expect(saved.modelThinkingLevels).toBeUndefined();
		});
	});

	describe("per-model thinking level memory", () => {
		it("round-trips a level under an opaque provider/id key", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getModelThinkingLevel("openai", "gpt-5.5")).toBeUndefined();
			manager.setModelThinkingLevel("openai", "gpt-5.5", "xhigh");
			await manager.flush();

			expect(manager.getModelThinkingLevel("openai", "gpt-5.5")).toBe("xhigh");
			const saved = JSON.parse(readFileSync(join(agentDir, "state.json"), "utf-8"));
			expect(saved.modelThinkingLevels).toEqual({ "openai/gpt-5.5": "xhigh" });
			expect(JSON.parse(readFileSync(settingsPath, "utf-8")).theme).toBe("dark");
		});

		it("preserves the last non-off level when the effective level becomes off", async () => {
			const settingsPath = join(agentDir, "state.json");
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			manager.setModelThinkingLevel("openai", "gpt-5.5", "high");
			manager.setModelThinkingLevel("openai", "gpt-5.5", "off");
			await manager.flush();

			const restarted = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(restarted.getModelThinkingLevel("openai", "gpt-5.5")).toBe("off");
			expect(restarted.getModelLastOnThinkingLevel("openai", "gpt-5.5")).toBe("high");
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toMatchObject({
				modelThinkingLevels: { "openai/gpt-5.5": "off" },
				modelLastOnThinkingLevels: { "openai/gpt-5.5": "high" },
			});
		});

		it("keeps ids containing slashes and colons opaque", async () => {
			const settingsPath = join(agentDir, "state.json");
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			manager.setModelThinkingLevel("openrouter", "z-ai/glm-5.2:exacto", "high");
			await manager.flush();

			expect(manager.getModelThinkingLevel("openrouter", "z-ai/glm-5.2:exacto")).toBe("high");
			const saved = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(saved.modelThinkingLevels).toEqual({ "openrouter/z-ai/glm-5.2:exacto": "high" });
		});

		it("deletes only the target key when set to undefined", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({ modelThinkingLevels: { "openai/gpt-5.5": "xhigh", "anthropic/opus": "medium" } }),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			manager.setModelThinkingLevel("openai", "gpt-5.5", undefined);
			await manager.flush();

			expect(manager.getModelThinkingLevel("openai", "gpt-5.5")).toBeUndefined();
			expect(manager.getModelThinkingLevel("anthropic", "opus")).toBe("medium");
			const saved = JSON.parse(readFileSync(join(agentDir, "state.json"), "utf-8"));
			expect(saved.modelThinkingLevels).toEqual({ "anthropic/opus": "medium" });
		});

		it("tolerates malformed persisted values", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					modelThinkingLevels: {
						"openai/number": 3,
						"openai/null": null,
						"openai/object": { level: "high" },
						"openai/unknown": "ultra",
						"openai/good": "high",
					},
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getModelThinkingLevel("openai", "number")).toBeUndefined();
			expect(manager.getModelThinkingLevel("openai", "null")).toBeUndefined();
			expect(manager.getModelThinkingLevel("openai", "object")).toBeUndefined();
			expect(manager.getModelThinkingLevel("openai", "unknown")).toBeUndefined();
			expect(manager.getModelThinkingLevel("openai", "good")).toBe("high");
		});

		it("tolerates a non-object modelThinkingLevels value", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ modelThinkingLevels: "nope" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			expect(manager.getModelThinkingLevel("openai", "gpt-5.5")).toBeUndefined();
		});

		it("tolerates malformed persisted last-on levels", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					modelLastOnThinkingLevels: {
						"openai/number": 3,
						"openai/off": "off",
						"openai/unknown": "ultra",
						"openai/good": "high",
					},
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getModelLastOnThinkingLevel("openai", "number")).toBeUndefined();
			expect(manager.getModelLastOnThinkingLevel("openai", "off")).toBeUndefined();
			expect(manager.getModelLastOnThinkingLevel("openai", "unknown")).toBeUndefined();
			expect(manager.getModelLastOnThinkingLevel("openai", "good")).toBe("high");
		});

		it("preserves a concurrently written model key (nested merge)", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			// Another session writes a DIFFERENT model key between our load and our save.
			writeFileSync(
				join(agentDir, "state.json"),
				JSON.stringify({ modelThinkingLevels: { "anthropic/opus": "low" } }),
			);

			manager.setModelThinkingLevel("openai", "gpt-5.5", "xhigh");
			await manager.flush();

			const saved = JSON.parse(readFileSync(join(agentDir, "state.json"), "utf-8"));
			expect(saved.modelThinkingLevels).toEqual({ "anthropic/opus": "low", "openai/gpt-5.5": "xhigh" });
		});

		it("preserves a concurrently written last-on key (nested merge)", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			writeFileSync(
				join(agentDir, "state.json"),
				JSON.stringify({ modelLastOnThinkingLevels: { "anthropic/opus": "low" } }),
			);

			manager.setModelLastOnThinkingLevel("openai", "gpt-5.5", "xhigh");
			await manager.flush();

			expect(JSON.parse(readFileSync(join(agentDir, "state.json"), "utf-8")).modelLastOnThinkingLevels).toEqual({
				"anthropic/opus": "low",
				"openai/gpt-5.5": "xhigh",
			});
		});

		it("does not migrate defaultThinkingLevel into the map", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ defaultThinkingLevel: "low" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getModelThinkingLevel("openai", "gpt-5.5")).toBeUndefined();
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			const saved = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(saved.modelThinkingLevels).toBeUndefined();
		});

		it("writes global settings only, ignoring project scope", async () => {
			const globalPath = join(agentDir, "state.json");
			const projectPath = join(projectDir, CONFIG_DIR_NAME, "settings.json");
			writeFileSync(projectPath, JSON.stringify({ theme: "project" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			manager.setModelThinkingLevel("openai", "gpt-5.5", "medium");
			await manager.flush();

			expect(JSON.parse(readFileSync(globalPath, "utf-8")).modelThinkingLevels).toEqual({
				"openai/gpt-5.5": "medium",
			});
			expect(JSON.parse(readFileSync(projectPath, "utf-8")).modelThinkingLevels).toBeUndefined();
		});
	});

	describe("per-model service tier memory", () => {
		it("round-trips and deletes tiers per model key", async () => {
			const settingsPath = join(agentDir, "state.json");
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getModelServiceTier("openai", "gpt-5.5")).toBeUndefined();
			manager.setModelServiceTier("openai", "gpt-5.5", "priority");
			manager.setModelServiceTier("openai", "gpt-5.5-codex", "auto");
			await manager.flush();

			expect(manager.getModelServiceTier("openai", "gpt-5.5")).toBe("priority");
			expect(manager.getModelServiceTier("openai", "gpt-5.5-codex")).toBe("auto");
			expect(JSON.parse(readFileSync(settingsPath, "utf-8")).modelServiceTiers).toEqual({
				"openai/gpt-5.5": "priority",
				"openai/gpt-5.5-codex": "auto",
			});

			manager.setModelServiceTier("openai", "gpt-5.5", undefined);
			await manager.flush();

			expect(manager.getModelServiceTier("openai", "gpt-5.5")).toBeUndefined();
			expect(JSON.parse(readFileSync(settingsPath, "utf-8")).modelServiceTiers).toEqual({
				"openai/gpt-5.5-codex": "auto",
			});
		});

		it("tolerates malformed persisted tiers", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					modelServiceTiers: { "openai/a": 1, "openai/b": null, "openai/c": "turbo", "openai/d": "flex" },
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			expect(manager.getModelServiceTier("openai", "a")).toBeUndefined();
			expect(manager.getModelServiceTier("openai", "b")).toBeUndefined();
			expect(manager.getModelServiceTier("openai", "c")).toBeUndefined();
			expect(manager.getModelServiceTier("openai", "d")).toBe("flex");
		});

		it("preserves a concurrently written tier key (nested merge)", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

			writeFileSync(
				join(agentDir, "state.json"),
				JSON.stringify({ modelServiceTiers: { "openai/other": "priority" } }),
			);

			manager.setModelServiceTier("openai", "gpt-5.5", "flex");
			await manager.flush();

			expect(JSON.parse(readFileSync(join(agentDir, "state.json"), "utf-8")).modelServiceTiers).toEqual({
				"openai/other": "priority",
				"openai/gpt-5.5": "flex",
			});
		});
	});
});

describe("routine settings keys", () => {
	let testDir = "";
	let agentDir = "";
	let projectDir = "";
	let settingsPath = "";
	const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as Parameters<
		typeof excludeRoutineOnlySettingsChanges
	>[4];

	beforeEach(() => {
		testDir = mkdtempSync(join(tmpdir(), "senpi-routine-settings-"));
		agentDir = join(testDir, "agent");
		projectDir = join(testDir, "project");
		settingsPath = join(agentDir, "settings.json");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) rmSync(testDir, { recursive: true });
	});

	function classify(previous: object, next: object): string[] {
		writeFileSync(settingsPath, JSON.stringify(previous, null, 2));
		const contents = new Map<string, string>();
		refreshSettingsContentSnapshots(contents, agentDir, projectDir);
		writeFileSync(settingsPath, JSON.stringify(next, null, 2));
		return excludeRoutineOnlySettingsChanges([settingsPath], contents, agentDir, projectDir, logger);
	}

	it("still reloads for non-routine key changes", () => {
		expect(
			classify(
				{ modelThinkingLevels: { "openai/gpt-5.5": "xhigh" } },
				{ modelThinkingLevels: { "openai/gpt-5.5": "high" }, extensions: ["/tmp/x.ts"] },
			),
		).toEqual([settingsPath]);
	});
});

describe("SettingsManager self-write tracking", () => {
	let now = 0;

	beforeEach(() => {
		now = 0;
		__setSelfWriteTrackerClockForTests(() => now);
		__resetSelfWriteTrackerForTests();
	});

	afterEach(() => {
		__resetSelfWriteTrackerForTests();
		__setSelfWriteTrackerClockForTests();
	});

	it("records file-backed writes process-wide by their resolved settings path", async () => {
		const testDir = mkdtempSync(join(tmpdir(), "senpi-settings-self-write-"));
		const agentDir = join(testDir, "agent");
		const projectDir = join(testDir, "project");
		mkdirSync(agentDir, { recursive: true });

		try {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			manager.setTheme("dark");
			manager.setDefaultModel("test-model");
			await manager.flush();

			const settingsPath = getSettingsPath(projectDir, agentDir, "global");
			const hash = createHash("sha256").update(readFileSync(settingsPath, "utf-8")).digest("hex");
			expect(wasSelfWrite(settingsPath, hash)).toBe(true);
		} finally {
			rmSync(testDir, { recursive: true, force: true });
		}
	});

	it("does not identify externally written content as a self-write", () => {
		const testDir = mkdtempSync(join(tmpdir(), "senpi-settings-self-write-external-"));
		const agentDir = join(testDir, "agent");
		const projectDir = join(testDir, "project");
		const settingsPath = getSettingsPath(projectDir, agentDir, "global");
		mkdirSync(agentDir, { recursive: true });

		try {
			const content = JSON.stringify({ theme: "external" });
			writeFileSync(settingsPath, content);
			expect(wasSelfWrite(settingsPath, createHash("sha256").update(content).digest("hex"))).toBe(false);
		} finally {
			rmSync(testDir, { recursive: true, force: true });
		}
	});

	it("records in-memory storage writes with the same tracker semantics", () => {
		const storage = new InMemorySettingsStorage();
		const content = JSON.stringify({ theme: "dark" });
		storage.withLock("global", () => content);

		const path = getInMemorySettingsPath("global");
		expect(wasSelfWrite(path, createHash("sha256").update(content).digest("hex"))).toBe(true);
	});

	it("retains hashes for rapid consecutive writes", async () => {
		const testDir = mkdtempSync(join(tmpdir(), "senpi-settings-self-write-rapid-"));
		const agentDir = join(testDir, "agent");
		const projectDir = join(testDir, "project");
		mkdirSync(agentDir, { recursive: true });

		try {
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
			manager.setTheme("first");
			manager.setTheme("second");
			await manager.flush();

			const path = getSettingsPath(projectDir, agentDir, "global");
			const firstHash = createHash("sha256")
				.update(JSON.stringify({ theme: "first" }, null, 2))
				.digest("hex");
			const secondHash = createHash("sha256")
				.update(JSON.stringify({ theme: "second" }, null, 2))
				.digest("hex");
			expect(wasSelfWrite(path, firstHash)).toBe(true);
			expect(wasSelfWrite(path, secondHash)).toBe(true);
		} finally {
			rmSync(testDir, { recursive: true, force: true });
		}
	});

	it("expires entries after the tracker TTL", () => {
		const storage = new InMemorySettingsStorage();
		const content = JSON.stringify({ theme: "dark" });
		storage.withLock("global", () => content);
		now = 15_001;

		expect(wasSelfWrite(getInMemorySettingsPath("global"), createHash("sha256").update(content).digest("hex"))).toBe(
			false,
		);
	});

	it("can reset the process-wide tracker between tests", () => {
		const storage = new InMemorySettingsStorage();
		const content = JSON.stringify({ theme: "dark" });
		storage.withLock("global", () => content);
		__resetSelfWriteTrackerForTests();

		expect(wasSelfWrite(getInMemorySettingsPath("global"), createHash("sha256").update(content).digest("hex"))).toBe(
			false,
		);
	});

	it("consumes a matching hash so a later identical external edit is not suppressed", () => {
		const storage = new InMemorySettingsStorage();
		const content = JSON.stringify({ theme: "dark" });
		const hash = createHash("sha256").update(content).digest("hex");
		storage.withLock("global", () => content);

		expect(wasSelfWrite(getInMemorySettingsPath("global"), hash)).toBe(true);
		expect(wasSelfWrite(getInMemorySettingsPath("global"), hash)).toBe(false);
	});
});
