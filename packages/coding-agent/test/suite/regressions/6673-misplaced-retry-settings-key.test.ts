import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSettingsPath, SettingsManager } from "../../../src/core/settings-manager.ts";

// senpi#6673: a `retry` key written at the top level of settings.json was ignored with no signal, so the shipped
// fallback chain ran in place of the configured one for weeks.
describe("issue #6673 misplaced retry settings key", () => {
	let root = "";
	let agentDir = "";
	let projectDir = "";

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "senpi-6673-"));
		agentDir = join(root, "agent");
		projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
	});

	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function writeSettings(scope: "global" | "project", settings: unknown): string {
		const path = getSettingsPath(projectDir, agentDir, scope);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(settings));
		return path;
	}

	it("warns that a top-level fallbackChains is ignored and names retry.fallbackChains", () => {
		const path = writeSettings("global", { fallbackChains: { "claude-opus-5-5": ["openai/gpt-6.2-sol"] } });

		const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

		expect(manager.getRawFallbackChains()).toBeUndefined();
		const errors = manager.drainErrors();
		expect(errors).toMatchObject([{ scope: "global", path }]);
		expect(errors[0]?.error.message).toContain('"fallbackChains"');
		expect(errors[0]?.error.message).toContain('"retry.fallbackChains"');
	});

	it("reports every misplaced retry key in a trusted project file", () => {
		writeSettings("project", { modelFallback: false, fallbackRevertPolicy: "never" });

		const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

		const messages = manager.drainErrors().map((entry) => `${entry.scope}: ${entry.error.message}`);
		expect(messages).toHaveLength(2);
		expect(messages[0]).toContain('project: Top-level setting "modelFallback"');
		expect(messages[1]).toContain('project: Top-level setting "fallbackRevertPolicy"');
	});

	it("stays silent for keys under retry and for top-level keys other settings own", () => {
		writeSettings("global", {
			retry: { fallbackChains: { "claude-opus-5-5": ["openai/gpt-6.2-sol"] }, maxRetries: 2 },
			providers: {},
			permissionPreset: "default",
		});

		const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });

		expect(manager.drainErrors()).toEqual([]);
	});

	it("reports a misplaced key that appears on reload", async () => {
		writeSettings("global", {});
		const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: true });
		expect(manager.drainErrors()).toEqual([]);

		writeSettings("global", { maxRetries: 5 });
		await manager.reload();

		const errors = manager.drainErrors();
		expect(errors).toHaveLength(1);
		expect(errors[0]?.error.message).toContain('"retry.maxRetries"');
	});
});
