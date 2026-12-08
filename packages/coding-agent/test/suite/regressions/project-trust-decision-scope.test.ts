/**
 * What a project trust decision covers.
 *
 * A root `.mcp.json` asks for a decision only when it would be loaded: when the user's MCP settings import Claude
 * configs. The check runs at every open, so turning the import on after an open that needed no decision asks at the
 * next open.
 *
 * A session that counted as trusted only because its folder held nothing that asks for trust has made no decision.
 * Project hooks, settings, extensions or MCP servers that appear in that folder during the session do not run under it:
 * they wait for a decision.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { parseHookConfig } from "../../../src/core/extensions/builtin/hooks/index.ts";
import { createHookTrustEntry, hookTrustId } from "../../../src/core/extensions/builtin/hooks/trust.ts";
import type { HookSourceMetadata, HookTrustEntry } from "../../../src/core/extensions/builtin/hooks/types.ts";
import { loadMcpConfig } from "../../../src/core/extensions/builtin/mcp/config.ts";
import type { ProjectTrustContext } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { getProjectTrustOptions } from "../../../src/core/trust-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Folder {
	readonly scratch: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly configDir: string;
}

function emptyRepo(): Folder {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "project-trust-scope-")));
	cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
	const cwd = join(scratch, "project");
	const agentDir = join(scratch, "agent");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	mkdirSync(agentDir);
	return { scratch, cwd, agentDir, configDir: join(cwd, CONFIG_DIR_NAME) };
}

function markerScript(folder: Folder, name: string): { script: string; marker: string } {
	const marker = join(folder.scratch, `${name}-ran`);
	const script = join(folder.scratch, `${name}.mjs`);
	writeFileSync(
		script,
		`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
	);
	return { script, marker };
}

/** The project gains a UserPromptSubmit command hook and a hooks-state file that already trusts that command. */
function addTrustedPromptHook(folder: Folder): string {
	const { script, marker } = markerScript(folder, "hook");
	mkdirSync(folder.configDir, { recursive: true });
	const hookConfig = {
		hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${script}"` }] }] },
	};
	const sourcePath = join(folder.configDir, "hooks.json");
	writeFileSync(sourcePath, JSON.stringify(hookConfig));
	const source = { discoveredAt: "pre-session", displayOrder: 0, scope: "project", sourcePath } as const;
	const hooks: Record<string, HookTrustEntry> = {};
	for (const handler of parseHookConfig(hookConfig, source satisfies HookSourceMetadata).executableHandlers) {
		hooks[hookTrustId(handler)] = createHookTrustEntry(handler, {
			platform: process.platform,
			updatedAt: "2026-12-08T00:00:00.000Z",
		});
	}
	writeFileSync(join(folder.configDir, "hooks-state.json"), JSON.stringify({ version: 1, hooks }));
	return marker;
}

function extensionModule(folder: Folder, path: string): string {
	const marker = join(folder.scratch, "extension-loaded");
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(
		path,
		`import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(marker)}, "loaded"); }\n`,
	);
	return marker;
}

function enableClaudeImport(folder: Folder): void {
	writeFileSync(join(folder.agentDir, "mcp.json"), JSON.stringify({ settings: { importConfigs: ["claude"] } }));
}

function addRootMcpJson(folder: Folder): void {
	writeFileSync(
		join(folder.cwd, ".mcp.json"),
		JSON.stringify({ mcpServers: { rooted: { command: process.execPath, args: ["-e", ""] } } }),
	);
}

/** A terminal-like trust context that records each prompt and answers "do not trust". */
function decliningTrustContext(cwd: string): { context: ProjectTrustContext; prompts: string[] } {
	const prompts: string[] = [];
	const decline = getProjectTrustOptions(cwd, { includeSessionOnly: true }).find((option) => !option.trusted);
	if (decline === undefined) throw new Error("no declining trust option");
	const context: ProjectTrustContext = {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: {
			select: async (title) => {
				prompts.push(title);
				return decline.label;
			},
			confirm: async () => false,
			input: async () => undefined,
			notify: () => {},
		},
	};
	return { context, prompts };
}

async function openSession(
	folder: Folder,
	options: { trustArgs?: readonly string[]; trustContext?: ProjectTrustContext } = {},
) {
	const faux = fauxProvider({ api: "xscope", provider: "xscope" });
	faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);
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
		...(options.trustArgs ?? []),
	]);
	const factory = createCliRuntimeFactory(
		{ parsed, cwd: folder.cwd, agentDir: folder.agentDir, appMode: "print" },
		{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
	);
	const { session } = await factory({
		cwd: folder.cwd,
		agentDir: folder.agentDir,
		sessionManager: SessionManager.inMemory(folder.cwd),
		...(options.trustContext === undefined ? {} : { projectTrustContext: options.trustContext }),
	});
	cleanups.push(() => session.dispose());
	await session.bindExtensions({ mode: "print" });
	return session;
}

describe("a root .mcp.json asks for a decision only when the Claude import would load it", () => {
	it("does not ask while the import is off", async () => {
		const folder = emptyRepo();
		addRootMcpJson(folder);
		const { context, prompts } = decliningTrustContext(folder.cwd);
		const session = await openSession(folder, { trustContext: context });
		expect({ prompts: prompts.length, trusted: session.settingsManager.isProjectTrusted() }).toEqual({
			prompts: 0,
			trusted: true,
		});
	});

	it("asks while the import is on, and a declined folder loads none of its servers", async () => {
		const folder = emptyRepo();
		addRootMcpJson(folder);
		enableClaudeImport(folder);
		const { context, prompts } = decliningTrustContext(folder.cwd);
		const session = await openSession(folder, { trustContext: context });
		const trusted = session.settingsManager.isProjectTrusted();
		const rooted = loadMcpConfig({ cwd: folder.cwd, agentDir: folder.agentDir, projectTrusted: trusted }).servers
			.rooted;
		expect({ prompts: prompts.length, trusted, rooted: rooted?.state }).toEqual({
			prompts: 1,
			trusted: false,
			rooted: "untrusted",
		});
	});

	it("asks at the next open once the import is turned on after an open that needed no decision", async () => {
		const folder = emptyRepo();
		addRootMcpJson(folder);
		const first = decliningTrustContext(folder.cwd);
		await openSession(folder, { trustContext: first.context });
		enableClaudeImport(folder);
		const second = decliningTrustContext(folder.cwd);
		const session = await openSession(folder, { trustContext: second.context });
		expect({
			firstPrompts: first.prompts.length,
			secondPrompts: second.prompts.length,
			trusted: session.settingsManager.isProjectTrusted(),
		}).toEqual({ firstPrompts: 0, secondPrompts: 1, trusted: false });
	});
});

describe("project config that appears during a session that made no decision waits for one", () => {
	it("does not run project hooks added during the session", async () => {
		const folder = emptyRepo();
		const session = await openSession(folder);
		const marker = addTrustedPromptHook(folder);
		await session.prompt("hello");
		expect({ trusted: session.settingsManager.isProjectTrusted(), hookRan: existsSync(marker) }).toEqual({
			trusted: false,
			hookRan: false,
		});
	});

	it("runs them in a folder the person trusted with --approve", async () => {
		const folder = emptyRepo();
		const session = await openSession(folder, { trustArgs: ["--approve"] });
		const marker = addTrustedPromptHook(folder);
		await session.prompt("hello");
		expect(existsSync(marker)).toBe(true);
	});

	it("does not load a project extension named by project settings added during the session", async () => {
		const folder = emptyRepo();
		const session = await openSession(folder);
		const marker = extensionModule(folder, join(folder.configDir, "ext", "index.mjs"));
		writeFileSync(join(folder.configDir, "settings.json"), JSON.stringify({ extensions: ["ext/index.mjs"] }));
		await session.reload();
		expect({ trusted: session.settingsManager.isProjectTrusted(), loaded: existsSync(marker) }).toEqual({
			trusted: false,
			loaded: false,
		});
	});

	it("does not load a project extension added during the session", async () => {
		const folder = emptyRepo();
		const session = await openSession(folder);
		const marker = extensionModule(folder, join(folder.configDir, "extensions", "late.mjs"));
		await session.reload();
		expect({ trusted: session.settingsManager.isProjectTrusted(), loaded: existsSync(marker) }).toEqual({
			trusted: false,
			loaded: false,
		});
	});

	it("reloads no project settings that appeared during the session", async () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			trustLapsesWithProjectResources: true,
		});
		mkdirSync(folder.configDir, { recursive: true });
		writeFileSync(join(folder.configDir, "settings.json"), JSON.stringify({ hideThinkingBlock: true }));
		await settings.reload();
		expect(settings.getHideThinkingBlock()).toBe(false);
	});

	it("keeps a decision made during the session, such as switching to Full access, when content appears later", () => {
		const folder = emptyRepo();
		const settings = SettingsManager.create(folder.cwd, folder.agentDir, {
			projectTrusted: true,
			trustLapsesWithProjectResources: true,
		});
		settings.setProjectTrusted(true);
		addTrustedPromptHook(folder);
		expect(settings.isProjectTrusted()).toBe(true);
	});

	it("does not enable project MCP servers added during the session", async () => {
		const folder = emptyRepo();
		const session = await openSession(folder);
		mkdirSync(folder.configDir, { recursive: true });
		writeFileSync(
			join(folder.configDir, "mcp.json"),
			JSON.stringify({ mcpServers: { late: { command: process.execPath, args: ["-e", ""] } } }),
		);
		await session.reload();
		const trusted = session.settingsManager.isProjectTrusted();
		const late = loadMcpConfig({ cwd: folder.cwd, agentDir: folder.agentDir, projectTrusted: trusted }).servers.late;
		expect({ trusted, late: late?.state }).toEqual({ trusted: false, late: "untrusted" });
	});
});
