/**
 * A hook listed by a parent folder's settings file is project content the session loads, so it waits for the trust
 * decision like the folder's own hooks. The session opens in a subfolder with no config dir of its own; the parent's
 * `<cfg>/settings.json` names a hook file whose SessionStart command writes a marker, and the user's global
 * `<agentDir>/hooks-state.json` already trusts that exact command (a project-scope state file would need a config dir in
 * the subfolder, which hides the parent's settings). Trusted with `--approve` the hook runs; with no decision it does
 * not.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { parseHookConfig } from "../../../src/core/extensions/builtin/hooks/index.ts";
import { createHookTrustEntry, hookTrustId } from "../../../src/core/extensions/builtin/hooks/trust.ts";
import type { HookSourceMetadata, HookTrustEntry } from "../../../src/core/extensions/builtin/hooks/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function parentSettingsHookRepo(): { cwd: string; agentDir: string; marker: string } {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "parent-settings-hooks-")));
	cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
	const parent = join(scratch, "repo");
	const parentConfigDir = join(parent, CONFIG_DIR_NAME);
	const cwd = join(parent, "sub");
	const agentDir = join(scratch, "agent");
	const marker = join(scratch, "hook-ran");
	mkdirSync(join(parent, ".git"), { recursive: true });
	mkdirSync(parentConfigDir);
	mkdirSync(cwd);
	mkdirSync(agentDir);
	const script = join(scratch, "hook.mjs");
	writeFileSync(
		script,
		`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
	);
	const hookConfig = {
		hooks: { SessionStart: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${script}"` }] }] },
	};
	const sourcePath = join(parentConfigDir, "parent-hooks.json");
	writeFileSync(sourcePath, JSON.stringify(hookConfig));
	writeFileSync(join(parentConfigDir, "settings.json"), JSON.stringify({ hooks: [sourcePath] }));
	const source = { discoveredAt: "pre-session", displayOrder: 0, scope: "project", sourcePath } as const;
	const hooks: Record<string, HookTrustEntry> = {};
	for (const handler of parseHookConfig(hookConfig, source satisfies HookSourceMetadata).executableHandlers) {
		hooks[hookTrustId(handler)] = createHookTrustEntry(handler, {
			platform: process.platform,
			updatedAt: "2026-12-08T00:00:00.000Z",
		});
	}
	writeFileSync(join(agentDir, "hooks-state.json"), JSON.stringify({ version: 1, hooks }));
	return { cwd, agentDir, marker };
}

async function startPrintSession(trustArgs: readonly string[]): Promise<{ projectTrusted: boolean; hookRan: boolean }> {
	const { cwd, agentDir, marker } = parentSettingsHookRepo();
	const faux = fauxProvider({ api: "xparenthooks", provider: "xparenthooks" });
	const model = faux.getModel();
	const parsed = parseArgs([
		"--print",
		"--no-skills",
		"--no-context-files",
		"--provider",
		model.provider,
		"--model",
		model.id,
		"--api-key",
		"faux-key",
		...trustArgs,
	]);
	const factory = createCliRuntimeFactory(
		{ parsed, cwd, agentDir, appMode: "print" },
		{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
	);
	const runtime = await createAgentSessionRuntime(factory, {
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
	});
	cleanups.push(() => runtime.dispose());
	await runtime.session.bindExtensions({ mode: "print" });
	return { projectTrusted: runtime.session.settingsManager.isProjectTrusted(), hookRan: existsSync(marker) };
}

describe("a hook listed by a parent folder's settings file and the trust decision", () => {
	it("runs once the folder is trusted with --approve", async () => {
		expect(await startPrintSession(["--approve"])).toEqual({ projectTrusted: true, hookRan: true });
	});

	it("does not run with no decision", async () => {
		expect(await startPrintSession([])).toEqual({ projectTrusted: false, hookRan: false });
	});
});
