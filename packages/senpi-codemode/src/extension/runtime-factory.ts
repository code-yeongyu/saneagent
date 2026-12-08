import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import {
	activeKillGuardEnvironment,
	agentChildEnvironmentOf,
	type ExtensionContext,
	type ExtensionToolContext,
	readKillGuardSetting,
	withBundledBunCommands,
	withCredentialProxy,
} from "@code-yeongyu/senpi";
import type { AgentExecuteTool } from "../bridges/agent-bridge.ts";
import type { EvalSchemaToolInfo } from "../bridges/schema-bridge.ts";
import type { CompletionRequest, CompletionResult } from "../completion/handler.ts";
import { resolveJsIsolation } from "../config/feature-settings.ts";
import { withoutUntrustedInterpreter } from "../config/project-trust.ts";
import {
	type CodemodeSettings,
	loadCodemodeSettings,
	type ResolvedCodemodeSettings,
	resolveEnabledLanguages,
} from "../config/settings.ts";
import { JsEnvironments } from "../environments/js-environments.ts";
import { EnvironmentError } from "../environments/py-installer.ts";
import { PythonEnvironments } from "../environments/python-environments.ts";
import type { HandleRegistry } from "../handles/handle-registry.ts";
import {
	createInterpreterDetector,
	type InterpreterAvailability,
	type InterpreterDetector,
	peekInterpreterAvailability,
} from "../interpreters/detect.ts";
import { processRuntimeInfo } from "../kernels/js/process-worker.ts";
import { sessionEnvironmentFrom } from "../kernels/session-env.ts";
import { resolveSessionArtifactsDir } from "../output/streaming-output.ts";
import { toolResultIsError } from "../tool/tool-result-marshal.ts";
import type { EnabledEvalLanguages, EvalLanguage, EvalRuntimeInfo, EvalRuntimes } from "../tool/types.ts";
import { createGitRunner, createNodeFsAccess } from "../written-files/scan-boundaries.ts";
import { WrittenFiles } from "../written-files/written-files.ts";
import { reachableToolNames } from "./reachable-tools.ts";
import { jsRuntimeInfo, runtimeInfoFromDetected, runtimesFromAvailability } from "./runtime-info.ts";
import {
	type CodemodeSessionManager,
	type CreateCodemodeSessionManagerOptions,
	createCodemodeSessionManager,
} from "./session-manager.ts";

export interface CodemodeRuntimeAPI {
	readonly executeTool: AgentExecuteTool;
	getActiveTools(): string[];
	getAllTools(): readonly EvalSchemaToolInfo[];
	/** True on a hand whose loop runs elsewhere; a host without it is never one. */
	isLoopRemote?(): boolean;
}

export interface RuntimeFactoryOptions {
	readonly detector?: InterpreterDetector;
	readonly createSessionManager?: (
		options: CreateCodemodeSessionManagerOptions,
	) => CodemodeSessionManager | Promise<CodemodeSessionManager>;
}

export type SessionRuntime = {
	readonly sessionId: string;
	readonly cwd: string;
	readonly parallelPoolWidth: number;
	readonly manager: CodemodeSessionManager;
	readonly enabledLanguages: EnabledEvalLanguages;
	readonly runtimes: EvalRuntimes;
	readonly settings: ResolvedCodemodeSettings;
	readonly artifactsDir: string;
	readonly executeTool: ReturnType<typeof createExecuteTool>;
	readonly spawns: boolean;
	readonly pythonEnvironments?: PythonEnvironments;
	readonly jsEnvironments: JsEnvironments;
	readonly writtenFiles: WrittenFiles;
};

export async function createRuntime(
	pi: CodemodeRuntimeAPI,
	ctx: ExtensionContext,
	event: unknown,
	complete: (request: CompletionRequest, ctx: ExtensionContext) => Promise<CompletionResult>,
	options: RuntimeFactoryOptions,
	handles?: HandleRegistry,
): Promise<SessionRuntime> {
	const projectTrusted = typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;
	const loaded = await loadCodemodeSettings({ cwd: ctx.cwd, projectTrusted });
	const trusted = withoutUntrustedInterpreter(
		loaded.settings,
		loaded.source,
		ctx.cwd,
		typeof ctx.isProjectTrusted === "function" ? () => ctx.isProjectTrusted() : undefined,
	);
	const settings: ResolvedCodemodeSettings = {
		...trusted.settings,
		languages: resolveEnabledLanguages(trusted.settings),
	};
	const detector = options.detector ?? createInterpreterDetector();
	const peeked = peekInterpreterAvailability(settings, detector);
	// Explicit languages.pyInterpreter is validated at session_start (and cached positively by path+mtime)
	// so trusted/broken explicit interpreters surface their notice immediately; default PATH discovery stays lazy.
	const availability: InterpreterAvailability =
		settings.languages.py && settings.languages.pyInterpreter !== undefined
			? {
					...peeked,
					py: { enabled: true, detected: await detector.detectExplicit(settings.languages.pyInterpreter) },
				}
			: peeked;
	const pyReason = availability.py.detected.ok ? undefined : availability.py.detected.reason;
	// An untrusted project's codemode file is never read; when one exists the user is told it was ignored.
	const ignoredProjectFile = projectTrusted ? undefined : await untrustedProjectCodemodeFile(ctx.cwd);
	reportSettingsProblems(ctx, [
		...loaded.warnings,
		...(trusted.warning === undefined ? [] : [trusted.warning]),
		...(ignoredProjectFile === undefined
			? []
			: [`${ignoredProjectFile} is ignored because this project is not trusted; it was not run`]),
		...(pyReason === undefined ? [] : [pyReason]),
	]);
	const enabledLanguages = enabledLanguagesFrom(settings, availability);
	const jsProcessIsolation = resolveJsIsolation(settings) === "process";
	const runtimes: Partial<Record<EvalLanguage, EvalRuntimeInfo>> = {
		...runtimesFromAvailability(
			availability,
			(jsProcessIsolation ? processRuntimeInfo(undefined) : undefined) ??
				jsRuntimeInfo(process.versions, process.execPath, jsProcessIsolation),
		),
	};
	const artifacts = resolveSessionArtifactsDir(ctx.sessionManager.getSessionFile());
	const activeTools = reachableToolNames(pi);
	// Kernels and their children never see the RPC host's supervisor hand-off (senpi#5635) or an engine-only name.
	const inheritedEnv = () => agentChildEnvironmentOf(process.env);
	const writtenFiles = new WrittenFiles({
		cwd: ctx.cwd,
		artifactsDir: artifacts.dir,
		git: createGitRunner(inheritedEnv),
		fs: createNodeFsAccess(),
		...(typeof ctx.agentDir === "string" && ctx.agentDir !== "" && existsSync(ctx.agentDir)
			? { cwdCachePath: join(ctx.agentDir, "cache", "codemode-written-files-cwd.json") }
			: {}),
		hooksRunHere: () => pi.isLoopRemote?.() !== true,
	});
	const executeTool = createExecuteTool(pi, activeTools, (toolName, params) =>
		writtenFiles.noteToolCall(toolName, params),
	);
	const create = options.createSessionManager ?? createCodemodeSessionManager;
	const sessionId = sessionIdFrom(event);
	const killGuard = readKillGuardSetting(ctx.cwd, ctx.agentDir) === "on";
	const pathEntry = bundledBunPathEntry();
	// The kill guard's runtime layer (senpi#5349): kernels and their children get the shims first on PATH and
	// bash's BASH_ENV wrapper, as the bash tool does.
	const killGuardEnv = killGuard ? activeKillGuardEnvironment({ ...process.env, ...pathEntry }, ctx.agentDir) : {};
	const sessionEnv = { ...sessionEnvironmentFrom(ctx), ...pathEntry, ...killGuardEnv, ...withheldCredentialEntries() };
	const configuredPoolWidth = settings.parallelPoolWidth;
	const parallelPoolWidth = Number.isFinite(configuredPoolWidth) ? Math.max(1, Math.trunc(configuredPoolWidth)) : 1;
	const pythonEnvironments =
		availability.py.detected.ok && enabledLanguages.py
			? new PythonEnvironments({
					artifactsDir: artifacts.dir,
					cwd: ctx.cwd,
					interpreter:
						availability.py.detected.version !== ""
							? availability.py.detected.path
							: async () => {
									const resolved = await detector.detect("py");
									if (!resolved.ok) {
										throw new EnvironmentError(
											"environment_installer_unavailable",
											resolved.reason ?? "No py interpreter is available",
										);
									}
									runtimes.py = runtimeInfoFromDetected("py", resolved);
									return resolved.path;
								},
					settings,
					inheritedEnv,
				})
			: undefined;
	const manager = await create({
		sessionId,
		ownerSessionId: ctx.sessionManager.getSessionId(),
		cwd: ctx.cwd,
		sessionEnv,
		inheritedEnv,
		killGuard,
		settings,
		availability,
		detector,
		onInterpreterResolved: (language, detected) => {
			runtimes[language] = runtimeInfoFromDetected(language, detected);
		},
		artifactsDir: artifacts.dir,
		executeTool,
		listTools: () => pi.getAllTools(),
		complete,
		...(handles === undefined ? {} : { handles }),
		...(pythonEnvironments === undefined ? {} : { environments: { python: pythonEnvironments } }),
	});
	return {
		sessionId,
		cwd: ctx.cwd,
		parallelPoolWidth,
		manager,
		enabledLanguages,
		runtimes,
		settings,
		artifactsDir: artifacts.dir,
		executeTool,
		spawns: activeTools.has(settings.taskTools.task),
		jsEnvironments: new JsEnvironments({
			artifactsDir: artifacts.dir,
			cwd: ctx.cwd,
			runtime: jsRuntimeInfo().name,
			env: { ...inheritedEnv(), ...sessionEnv },
			settings,
		}),
		writtenFiles,
		...(pythonEnvironments === undefined ? {} : { pythonEnvironments }),
	};
}

async function untrustedProjectCodemodeFile(cwd: string): Promise<string | undefined> {
	const projectFile = join(cwd, ".senpi", "codemode.json");
	return access(projectFile).then(
		() => projectFile,
		() => undefined,
	);
}

/** Settings problems reach the user: a notice with a UI, otherwise stderr (print and RPC runs). */
function reportSettingsProblems(ctx: ExtensionContext, problems: readonly string[]): void {
	for (const problem of problems) {
		if (ctx.hasUI) ctx.ui.notify(`[senpi-codemode] ${problem}`, "warning");
		else console.error(`[senpi-codemode] ${problem}`);
	}
}

// The OmO desktop renders a page only from a top-level show_html_page call; one made from a cell is recorded inside
// the eval call, so the page was never shown while the tool told the model it was (senpi#6391).
const TOP_LEVEL_ONLY_TOOL_REFUSALS: ReadonlyMap<string, string> = new Map([
	[
		"show_html_page",
		"show_html_page cannot run inside eval: a page shown from a cell never reaches the reader. Build the HTML in the cell if you like, then call show_html_page directly as its own tool call.",
	],
]);

export function createExecuteTool(
	pi: CodemodeRuntimeAPI,
	activeTools?: ReadonlySet<string>,
	/** Told of each call that completed through the session's hooks without an error. */
	onCompleted?: (toolName: string, params: unknown) => Promise<void>,
) {
	// A cell names tools directly and cannot run tool_search first, so eval opts in to
	// lazy activation. Eligibility still belongs to the extension that registered the tool.
	const wrap = (invoke: AgentExecuteTool): AgentExecuteTool =>
		Object.assign(
			(...args: Parameters<AgentExecuteTool>) => {
				const [toolName, params, executeOptions] = args;
				const refusal = TOP_LEVEL_ONLY_TOOL_REFUSALS.get(toolName);
				if (refusal !== undefined) return Promise.reject(new Error(refusal));
				const call = invoke(toolName, params, { ...executeOptions, activateInactiveTool: true });
				if (onCompleted === undefined) return call;
				return call.then(async (result) => {
					if (!toolResultIsError(result)) await onCompleted(toolName, params);
					return result;
				});
			},
			{
				isToolAvailable: (name: string): boolean => (activeTools ?? reachableToolNames(pi)).has(name),
			},
		);
	const executeTool = wrap((...args) => pi.executeTool(...args));
	return Object.assign(executeTool, {
		forInvocation: (ctx: ExtensionToolContext) =>
			ctx.executeSessionTool ? wrap(ctx.executeSessionTool) : executeTool,
	});
}

// In a compiled executable, Bun Shell runs `bun` as this executable unless PATH has one, which booted
// a second agent from `bun test` in a cell (omo#9362). Kernel children get the same bundled `bun`
// directory the bash tool's PATH carries.
function bundledBunPathEntry(): Record<string, string> {
	const env = withBundledBunCommands(process.env);
	if (env === process.env) return {};
	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const value = env[pathKey];
	return value === undefined ? {} : { [pathKey]: value };
}

// senpi#6820: kernels and their children get the bash tool's view of declared credentials (a placeholder plus the
// proxy route). The session environment overrides each kernel's inherited environment, so the value never reaches one.
function withheldCredentialEntries(): Record<string, string> {
	const entries: Record<string, string> = {};
	for (const [name, value] of Object.entries(withCredentialProxy(process.env)))
		if (value !== undefined && value !== process.env[name]) entries[name] = value;
	return entries;
}

function sessionIdFrom(event: unknown): string {
	if (typeof event === "object" && event !== null && "sessionId" in event && typeof event.sessionId === "string") {
		return event.sessionId;
	}
	return crypto.randomUUID();
}

export function enabledLanguagesFrom(
	settings: CodemodeSettings,
	availability: InterpreterAvailability,
): Record<EvalLanguage, boolean> {
	return {
		py: settings.languages.py && availability.py.detected.ok,
		js: settings.languages.js && availability.js.detected.ok,
		rb: settings.languages.rb && availability.rb.detected.ok,
		jl: settings.languages.jl && availability.jl.detected.ok,
	};
}
