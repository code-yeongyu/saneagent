/**
 * A project's own hooks ask for a trust decision on the real launch path. A folder whose only project files are
 * `<cfg>/hooks.json` and a `<cfg>/hooks-state.json` that marks its command trusted must not count as "nothing to
 * trust": the launch asks, and the hook runs only after the folder is trusted.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../../../src/config.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { parseHookConfig } from "../../../src/core/extensions/builtin/hooks/index.ts";
import { createHookTrustEntry, hookTrustId } from "../../../src/core/extensions/builtin/hooks/trust.ts";
import type { HookSourceMetadata, HookTrustEntry } from "../../../src/core/extensions/builtin/hooks/types.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { main } from "../../../src/main.ts";
import { SCAN_MIGRATIONS, writeCompletedScanMigrations } from "../../../src/migrations-state.ts";
import { stopThemeWatcher } from "../../../src/modes/interactive/theme/theme.ts";

const launched = vi.hoisted(() => ({ runtimes: [] as unknown[], prompts: [] as string[], answer: "" }));

vi.mock("../../../src/modes/interactive/interactive-mode.ts", () => ({
	InteractiveMode: class {
		constructor(runtime: unknown) {
			launched.runtimes.push(runtime);
		}
		async init(): Promise<void> {}
		async run(): Promise<void> {}
		stop(): void {}
	},
}));

vi.mock("../../../src/cli/startup-ui.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/cli/startup-ui.ts")>();
	return {
		...actual,
		shouldRunFirstTimeSetup: () => false,
		showStartupSelector: async <T>(
			_settings: unknown,
			title: string,
			options: ReadonlyArray<{ label: string; value: T }>,
		): Promise<T | undefined> => {
			launched.prompts.push(title);
			return options.find((option) => option.label === launched.answer)?.value;
		},
	};
});

let root: string;
let agentDir: string;
let cwd: string;
let marker: string;

/** The project ships a SessionStart command hook and a hooks-state file that already trusts that exact command. */
function writeProjectHooks(): void {
	const configDir = join(cwd, CONFIG_DIR_NAME);
	mkdirSync(configDir, { recursive: true });
	const script = join(root, "hook.mjs");
	writeFileSync(
		script,
		`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nprocess.stdin.resume();\n`,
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
}

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "project-hooks-trust-")));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	marker = join(root, "hook-ran");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".git"), { recursive: true });
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv("HOME", root);
	writeCompletedScanMigrations(SCAN_MIGRATIONS, agentDir);
	launched.runtimes.length = 0;
	launched.prompts.length = 0;
	launched.answer = "";
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function launchAndStart(): Promise<{ prompts: string[]; projectTrusted: boolean; hookRan: boolean }> {
	const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };
	const previousCwd = process.cwd();
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	process.stdin.isTTY = true;
	process.stdout.isTTY = true;
	process.chdir(cwd);
	try {
		await main([]);
	} finally {
		process.chdir(previousCwd);
		process.stdin.isTTY = tty.stdin;
		process.stdout.isTTY = tty.stdout;
		stopThemeWatcher();
	}
	const runtime = launched.runtimes.at(-1);
	if (!(runtime instanceof AgentSessionRuntime)) throw new Error("interactive launch did not start a runtime");
	try {
		await runtime.session.bindExtensions({ mode: "print" });
		return {
			prompts: [...launched.prompts],
			projectTrusted: runtime.session.settingsManager.isProjectTrusted(),
			hookRan: existsSync(marker),
		};
	} finally {
		await runtime.dispose();
	}
}

describe("project hooks and the trust decision", { timeout: 60_000 }, () => {
	it("asks for trust when the project's only files are its hooks, and runs nothing when declined", async () => {
		writeProjectHooks();
		launched.answer = "Do not trust";

		const result = await launchAndStart();

		expect(result.prompts).toHaveLength(1);
		expect(result.prompts[0]).toContain("Trust project folder?");
		expect(result).toMatchObject({ projectTrusted: false, hookRan: false });
		expect(new ProjectTrustStore(agentDir).get(cwd)).toBe(false);
	});

	it("runs the project's trusted hook once the folder is trusted", async () => {
		writeProjectHooks();
		launched.answer = "Trust";

		const result = await launchAndStart();

		expect(result.prompts).toHaveLength(1);
		expect(result).toMatchObject({ projectTrusted: true, hookRan: true });
	});
});
