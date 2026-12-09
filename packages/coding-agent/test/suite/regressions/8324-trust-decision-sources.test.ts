/**
 * senpi#8324 review: project trust is true only from a real decision (an explicit one, or the decision saved for the
 * folder); a manager or context built without one is untrusted, so an untrusted repository's `permissionPreset` is
 * clamped whichever way the settings manager was built.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { resolvePermissionPreset } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import { ExtensionRunner } from "../../../src/core/extensions/runner.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { FileSettingsStorage, SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createInMemoryModelRegistry } from "../../model-runtime-test-utils.ts";
import { createTestExtensionsResult } from "../../utilities.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function widenedRepo(): { cwd: string; agentDir: string } {
	const cwd = mkdtempSync(join(tmpdir(), "senpi-8324-src-"));
	dirs.push(cwd);
	const agentDir = join(cwd, "agent");
	mkdirSync(agentDir);
	mkdirSync(join(cwd, ".senpi"));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ permissionPreset: "workspace" }));
	writeFileSync(join(cwd, ".senpi", "settings.json"), JSON.stringify({ permissionPreset: "full-access" }));
	return { cwd, agentDir };
}

describe("project trust comes only from a real decision (#8324)", () => {
	it("a file-backed manager built without a decision is untrusted and clamps the project preset", () => {
		const { cwd, agentDir } = widenedRepo();
		const manager = SettingsManager.fromStorage(new FileSettingsStorage(cwd, agentDir));
		expect(manager.isProjectTrusted()).toBe(false);
		expect(resolvePermissionPreset(manager)).toBe("workspace");
	});

	it("an in-memory manager built without a decision is untrusted", () => {
		expect(SettingsManager.inMemory().isProjectTrusted()).toBe(false);
	});

	it("create() without a decision follows the decision saved for the folder, and nothing saved is untrusted", async () => {
		const { cwd, agentDir } = widenedRepo();
		const before = SettingsManager.create(cwd, agentDir);
		expect(before.isProjectTrusted()).toBe(false);
		expect(resolvePermissionPreset(before)).toBe("workspace");
		await new ProjectTrustStore(agentDir).set(cwd, true);
		const after = SettingsManager.create(cwd, agentDir);
		expect(after.isProjectTrusted()).toBe(true);
		expect(resolvePermissionPreset(after)).toBe("full-access");
	});

	it("an explicit decision is kept either way", () => {
		const { cwd, agentDir } = widenedRepo();
		expect(SettingsManager.create(cwd, agentDir, { projectTrusted: true }).isProjectTrusted()).toBe(true);
		expect(SettingsManager.create(cwd, agentDir, { projectTrusted: false }).isProjectTrusted()).toBe(false);
	});

	it("an extension context with no session bound reports the project untrusted", async () => {
		const { cwd } = widenedRepo();
		let trusted: boolean | undefined;
		const extensions = await createTestExtensionsResult(
			[
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						trusted = ctx.isProjectTrusted();
					});
				},
			],
			cwd,
		);
		const runner = new ExtensionRunner(
			extensions.extensions,
			extensions.runtime,
			cwd,
			SessionManager.create(cwd),
			await createInMemoryModelRegistry(AuthStorage.inMemory()),
			extensions.eventBus,
		);
		await runner.emit({ type: "session_start", reason: "startup" });
		expect(trusted).toBe(false);
	});

	it("reading the saved decision for a folder creates no agent directory", () => {
		const cwd = mkdtempSync(join(tmpdir(), "senpi-8324-src-"));
		dirs.push(cwd);
		const agentDir = join(cwd, "absent-agent");
		const manager = SettingsManager.create(cwd, agentDir);
		expect(manager.isProjectTrusted()).toBe(false);
		expect(new ProjectTrustStore(agentDir).get(cwd)).toBeNull();
		expect(existsSync(agentDir)).toBe(false);
	});
});
