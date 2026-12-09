/**
 * A project's own hooks ask for a trust decision. A folder whose only project files are `<cfg>/hooks.json` and a
 * `<cfg>/hooks-state.json` that marks its command trusted must not count as "nothing to trust": with no decision the
 * session is untrusted and the hook does not run; trusted with `--approve`, it runs.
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

/** The project ships a SessionStart command hook and a hooks-state file that already trusts that exact command. */
function hooksOnlyRepo(): { cwd: string; agentDir: string; marker: string } {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "project-hooks-trust-")));
	cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
	const cwd = join(scratch, "project");
	const agentDir = join(scratch, "agent");
	const configDir = join(cwd, CONFIG_DIR_NAME);
	const marker = join(scratch, "hook-ran");
	mkdirSync(configDir, { recursive: true });
	mkdirSync(join(cwd, ".git"));
	mkdirSync(agentDir);
	const script = join(scratch, "hook.mjs");
	writeFileSync(
		script,
		`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
	);
	const hookConfig = {
		hooks: { SessionStart: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${script}"` }] }] },
	};
	const sourcePath = join(configDir, "hooks.json");
	writeFileSync(sourcePath, JSON.stringify(hookConfig));
	const source = { discoveredAt: "pre-session", displayOrder: 0, scope: "project", sourcePath } as const;
	const hooks: Record<string, HookTrustEntry> = {};
	for (const handler of parseHookConfig(hookConfig, source satisfies HookSourceMetadata).executableHandlers) {
		hooks[hookTrustId(handler)] = createHookTrustEntry(handler, {
			platform: process.platform,
			updatedAt: "2026-12-08T00:00:00.000Z",
		});
	}
	writeFileSync(join(configDir, "hooks-state.json"), JSON.stringify({ version: 1, hooks }));
	return { cwd, agentDir, marker };
}

async function startPrintSession(trustArgs: readonly string[]): Promise<{ projectTrusted: boolean; hookRan: boolean }> {
	const { cwd, agentDir, marker } = hooksOnlyRepo();
	const faux = fauxProvider({ api: "xhooks", provider: "xhooks" });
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

describe("project hooks and the trust decision", () => {
	it("leaves a hooks-only project untrusted with no decision, and its hook does not run", async () => {
		expect(await startPrintSession([])).toEqual({ projectTrusted: false, hookRan: false });
	});

	it("runs the project's trusted hook once the folder is trusted with --approve", async () => {
		expect(await startPrintSession(["--approve"])).toEqual({ projectTrusted: true, hookRan: true });
	});
});
