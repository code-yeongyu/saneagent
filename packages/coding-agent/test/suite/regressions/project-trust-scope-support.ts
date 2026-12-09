import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { afterEach } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { parseHookConfig } from "../../../src/core/extensions/builtin/hooks/index.ts";
import { createHookTrustEntry, hookTrustId } from "../../../src/core/extensions/builtin/hooks/trust.ts";
import type { HookSourceMetadata, HookTrustEntry } from "../../../src/core/extensions/builtin/hooks/types.ts";
import type { ExtensionFactory, ProjectTrustContext } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { getProjectTrustOptions } from "../../../src/core/trust-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";

const cleanups: Array<() => Promise<void> | void> = [];

export function cleanUpAfterEach(): void {
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});
}

export interface Folder {
	readonly scratch: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly configDir: string;
}

export function emptyRepo(): Folder {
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

/**
 * The project gains a command hook (UserPromptSubmit unless `event` names another), and a hooks-state file that already
 * trusts that exact command: the project's own `<cfg>/hooks-state.json`, or the user's global `<agentDir>/hooks-state.json`.
 */
export function addTrustedPromptHook(
	folder: Folder,
	trustedIn: "project" | "global" = "project",
	event = "UserPromptSubmit",
): string {
	const { script, marker } = markerScript(folder, "hook");
	mkdirSync(folder.configDir, { recursive: true });
	const hookConfig = {
		hooks: { [event]: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${script}"` }] }] },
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
	const stateDir = trustedIn === "project" ? folder.configDir : folder.agentDir;
	writeFileSync(join(stateDir, "hooks-state.json"), JSON.stringify({ version: 1, hooks }));
	return marker;
}

export function extensionModule(folder: Folder, path: string): string {
	const marker = join(folder.scratch, "extension-loaded");
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(
		path,
		`import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(marker)}, "loaded"); }\n`,
	);
	return marker;
}

export function enableClaudeImport(folder: Folder): void {
	writeFileSync(join(folder.agentDir, "mcp.json"), JSON.stringify({ settings: { importConfigs: ["claude"] } }));
}

export function addRootMcpJson(folder: Folder): void {
	writeFileSync(
		join(folder.cwd, ".mcp.json"),
		JSON.stringify({ mcpServers: { rooted: { command: process.execPath, args: ["-e", ""] } } }),
	);
}

/** A trust context with a UI, like a desktop or RPC client, that records each prompt and gives one answer. */
export function answeringTrustContext(
	cwd: string,
	answer: "trust" | "decline",
): { context: ProjectTrustContext; prompts: string[] } {
	const prompts: string[] = [];
	const option = getProjectTrustOptions(cwd, { includeSessionOnly: true }).find(
		(candidate) => candidate.trusted === (answer === "trust"),
	);
	if (option === undefined) throw new Error(`no "${answer}" trust option`);
	const context: ProjectTrustContext = {
		cwd,
		mode: "tui",
		hasUI: true,
		ui: {
			select: async (title) => {
				prompts.push(title);
				return option.label;
			},
			confirm: async () => false,
			input: async () => undefined,
			notify: () => {},
		},
	};
	return { context, prompts };
}

export async function openSession(
	folder: Folder,
	options: {
		trustArgs?: readonly string[];
		trustContext?: ProjectTrustContext;
		responses?: AssistantMessage[];
		extensions?: ExtensionFactory[];
	} = {},
) {
	const faux = fauxProvider({ api: "xscope", provider: "xscope" });
	faux.setResponses(
		options.responses ?? [fauxAssistantMessage([fauxText("ok")]), fauxAssistantMessage([fauxText("ok")])],
	);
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
		{ extensionFactories: [(pi) => pi.registerProvider(faux.provider), ...(options.extensions ?? [])] },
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
