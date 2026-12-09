import type { HandFileGuards } from "./hand-file-ops.ts";
import { randomUUID } from "node:crypto";
import { type AgentSessionRuntimeDiagnostic, createAgentSessionServices } from "../../core/agent-session-services.ts";
import { lateLoopRoute, loopWakeRoute } from "../../core/execution/hand-wake-route.ts";
import type { InlineExtension } from "../../core/extensions/types.ts";
import { PresentationBroker } from "../../core/extensions/ui-presentation.ts";
import { bootstrapRuntime, buildToolRegistry } from "../../core/runtime/bootstrap.ts";
import { SettingsManager } from "../../core/settings-manager.ts";
import {
	armedEvalOnlyToolNames,
	registeredEvalOnlyToolNames,
	resolveEvalOnlyToolNames,
} from "../../core/runtime/active-tools.ts";
import { toolInfosOf } from "../../core/tool-info.ts";
import { childModuleRoots } from "../../core/tool-dispatch/offload.ts";
import { createToolChildRuntime } from "../../core/tool-dispatch/tool-child-runtime.ts";
import { builtInExtensions } from "../../extensions/index.ts";
import type { CliRuntimeConfiguration } from "../../main.ts";
import { looplessToolSelection, resolveCliPaths, resolveLooplessSettings } from "./loopless-runtime-settings.ts";
import {
	isLooplessExecuteGranted,
	type LooplessExecuteGrant,
	LooplessExecuteRefusedError,
	looplessGrantRunsToolHandlers,
} from "./loopless-execute-grant.ts";
import { createBrainCalls } from "./loopless-brain-calls.ts";
import { type LooplessRuntime, type LooplessRuntimeFactory, LooplessToolNotFoundError } from "./loopless-runtime.ts";
import { runLooplessToolCall } from "./loopless-tool-call.ts";
import { createLoopHookCall } from "./loop-hook-call.ts";
import { extensionLoopHooks } from "./loopless-loop-hooks.ts";
import { withToolCatalog } from "./hand-tool-catalog.ts";
import { extensionToolHandlers, type TwoSidedHome } from "./loopless-tool-handlers.ts";
import { toolChildModuleRoots } from "./tool-child/session-child.ts";
import { startupProjectTrusted } from "../../core/project-trust.ts";

/**
 * Builds loopless runtimes from the same launch configuration as `createCliRuntimeFactory`: the same
 * cwd-bound services (settings, project trust, model registry, extensions and their flags), then the tool
 * registry through `bootstrapRuntime()` / `buildToolRegistry()` (senpi#5222) on a runner without a session
 * (senpi#5223), so nothing is ever written to a session file. Tools are placed by the same tool-child runtime
 * a session builds (senpi#5227), so `--tool-runtime child` runs child-placed work on this runtime's own child.
 */
export function createLooplessRuntimeFactory(
	configuration: CliRuntimeConfiguration,
	local: {
		extensionFactories?: InlineExtension[];
		startupSettingsManager?: SettingsManager;
		/** Required for `execute`; see `loopless-execute-grant.ts`. */
		executeGrant?: LooplessExecuteGrant;
		/** Where two-sided extensions run whole; see `extensionToolHandlers`. Default: with the loop. */
		twoSidedHome?: TwoSidedHome;
	} = {},
): LooplessRuntimeFactory {
	const { parsed, agentDir, toolRuntime } = configuration;
	const extensionFactories = local.extensionFactories ?? builtInExtensions;
	const startupSettingsManager =
		local.startupSettingsManager ??
		SettingsManager.create(configuration.cwd, configuration.agentDir, {
			projectTrusted: startupProjectTrusted(parsed.projectTrustOverride, configuration.cwd, configuration.agentDir),
		});
	return async (profile) => {
		const { cwd } = profile;
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
		const { settingsManager, flagValues, reloadOptions } = await resolveLooplessSettings(
			configuration,
			startupSettingsManager,
			profile,
			diagnostics,
		);
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager,
			modelRuntimeSignal: AbortSignal.timeout(15_000),
			extensionFlagValues: flagValues,
			...(reloadOptions ? { resourceLoaderReloadOptions: reloadOptions } : {}),
			resourceLoaderOptions: {
				sessionKind: profile.launchProfile?.sessionKind,
				sessionContext: profile.launchProfile?.sessionContext,
				placement: local.twoSidedHome === "hand" ? "hosted-hand" : "hand",
				additionalExtensionPaths: resolveCliPaths(cwd, parsed.extensions),
				additionalSkillPaths: resolveCliPaths(cwd, parsed.skills),
				additionalPromptTemplatePaths: resolveCliPaths(cwd, parsed.promptTemplates),
				additionalThemePaths: resolveCliPaths(cwd, parsed.themes),
				noExtensions: parsed.noExtensions,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noThemes: parsed.noThemes,
				noContextFiles: parsed.noContextFiles,
				extensionFactories,
			},
		});
		const extensionsResult = services.resourceLoader.getExtensions();
		diagnostics.push(
			...services.diagnostics,
			...extensionsResult.errors.map(({ path, error }) => ({
				type: "warning" as const,
				message: `Failed to load extension "${path}": ${error}`,
			})),
			...(extensionsResult.warnings ?? []).map(({ path, warning }) => ({
				type: "warning" as const,
				message: `Extension package "${path}": ${warning}`,
			})),
		);
		let execute: LooplessRuntime["execute"] = () => Promise.reject(new Error("Loopless runtime is not ready"));
		let toolNames: () => readonly string[] = () => [];
		const toolChildRuntime = createToolChildRuntime({
			toolRuntime: toolRuntime ?? "in-process",
			agentDir,
			scopeId: `loopless-${randomUUID()}`,
			cwd: services.cwd,
			moduleRoots: () => [
				...toolChildModuleRoots(runtime.extensionRunner.getAllRegisteredTools()),
				...childModuleRoots(runtime.extensionRunner.getAllChildModules()),
			],
			hostCallDeps: {
				cwd: services.cwd,
				executeNested: async (_parentToolCallId, name, args, signal) => {
					const toolCall = { type: "toolCall" as const, id: `nested-${randomUUID()}`, name, arguments: {} };
					const result = await execute(name, toolCall.id, args, signal);
					return { toolCall, result, isError: result.isError === true };
				},
				callableToolNames: () => toolNames(),
				target: () => undefined,
				filesystemPolicy: () => runtime.filesystemPolicy,
			},
			onRecord: () => {},
		});
		const { dispatcher, toolChild } = toolChildRuntime;
		const runtime = bootstrapRuntime({
			cwd: services.cwd,
			settingsManager: services.settingsManager,
			extensionsResult,
			modelRegistry: services.modelRegistry,
			toolDispatcher: dispatcher,
		});
		const toolSelection = looplessToolSelection(parsed, services.settingsManager);
		const buildRegistry = () =>
			buildToolRegistry({
				baseToolDefinitions: runtime.baseToolDefinitions,
				runner: runtime.extensionRunner,
				dispatcher,
				...toolSelection.filters,
			});
		// Rebuilt whenever an extension registers a tool after the build (an MCP server's tools attach at a context's
		// first tool call), as a session's registry is (senpi#5747).
		let registry = buildRegistry();
		toolNames = () => [...registry.toolRegistry.keys()];
		const getLoadedHookSources = services.resourceLoader.getLoadedHookSources?.bind(services.resourceLoader);
		const { wake } = profile;
		const loopWake = wake === undefined ? undefined : loopWakeRoute(wake);
		const loopHookCall = createLoopHookCall(
			lateLoopRoute(wake, (error) =>
				runtime.extensionRunner.emitError({ extensionPath: "<loop-hook-call>", event: "late_effect", error }),
			),
		);
		const brainCalls = createBrainCalls();
		runtime.extensionRunner.bindSessionlessFacts({
			isProjectTrusted: () => services.settingsManager.isProjectTrusted(),
			refreshProjectTrust: () => services.settingsManager.refreshProjectTrust(),
			refreshTools: () => {
				registry = buildRegistry();
			},
			isModelIssuedToolCall: brainCalls.isModelIssuedToolCall,
			promptSurfaceOf: brainCalls.promptSurfaceOf,
			inlineHtmlOf: brainCalls.inlineHtmlOf,
			getAllTools: () =>
				toolInfosOf(
					registry.definitions,
					registeredEvalOnlyToolNames(
						armedEvalOnlyToolNames(
							resolveEvalOnlyToolNames(registry.definitions, undefined),
							registry.toolRegistry,
						),
						registry.toolRegistry,
					),
				),
			loopHookCall: () => loopHookCall.current(),
			loopHookSend: () => loopHookCall.sender(),
			loopHookWrite: () => loopHookCall.writer(),
			getAgentDir: () => agentDir,
			...(loopWake === undefined ? {} : { loopWake }),
			...(getLoadedHookSources ? { getLoadedHookSources } : {}),
		});
		// A forwarded loop event's handlers are bounded as a session bounds them, by this runtime's own settings.
		runtime.extensionRunner.setEventHandlerBudget(
			() => ({
				warnMs: services.settingsManager.getExtensionEventHandlerWarnMs(),
				timeoutMs: services.settingsManager.getExtensionEventHandlerTimeoutMs(),
			}),
			(stall) => {
				if (stall.stage === "warn")
					console.warn(
						`Extension ${stall.extensionPath} is still running its ${stall.event} handler after ${stall.elapsedMs}ms.`,
					);
			},
		);
		// On a hand, a call's extension UI is presented by the loop that owns the call (S30); a notice made outside any
		// call, or after its call ended, goes to the loop as a wake (H3).
		const presentation = new PresentationBroker(
			(error) =>
				runtime.extensionRunner.emitError({
					extensionPath: "<presentation-port>",
					event: "ui_presentation",
					error: `A presentation could not reach the attached client: ${error instanceof Error ? error.message : String(error)}`,
				}),
			loopWake?.notify,
		);
		runtime.extensionRunner.setUiBroker(presentation);
		const toolHandlers = looplessGrantRunsToolHandlers(local.executeGrant)
			? extensionToolHandlers(runtime.extensionRunner, local.twoSidedHome)
			: undefined;
		execute = (name, toolCallId, params, signal, nested, facts, planes) => {
			if (!isLooplessExecuteGranted(local.executeGrant))
				return Promise.reject(
					new LooplessExecuteRefusedError(
						"no executor runs the tool_call/tool_result handlers for this runtime yet",
					),
				);
			const tool = registry.toolRegistry.get(name);
			if (tool === undefined) return Promise.reject(new LooplessToolNotFoundError(name));
			return brainCalls.run(toolCallId, facts, () =>
				presentation.present(nested, planes ?? [], () =>
					runLooplessToolCall(
						tool,
						{
							toolCallId,
							params,
							...(signal ? { signal } : {}),
							...(nested ? { nested } : {}),
						},
						toolHandlers,
					),
				),
			);
		};
		const fileGuards: HandFileGuards | undefined =
			toolHandlers !== undefined && isLooplessExecuteGranted(local.executeGrant)
				? {
						// A file operation's tool_call check presents its handlers' UI through the port with that operation's nested
						// requester. It reaches the attached client only when the brain lets file operations host the presentation
						// plane (`filePlanes`); by default it does not, so the UI stays on the hand and the refusal is reported.
						beforeToolCall: (toolName, toolCallId, input, nested) =>
							presentation.present(nested, [], () =>
								toolHandlers.beforeToolCall({ toolName, toolCallId, input, ...(nested ? { nested } : {}) }),
							),
						filesystemPolicy: () => runtime.filesystemPolicy,
					}
				: undefined;
		return {
			cwd: services.cwd,
			get definitions() {
				return registry.definitions;
			},
			diagnostics,
			fileGuards,
			execute: (name, toolCallId, params, signal, nested, facts, planes) =>
				execute(name, toolCallId, params, signal, nested, facts, planes),
			runLoopHooks: withToolCatalog(
				extensionLoopHooks(runtime.extensionRunner, local.twoSidedHome ?? "loop", services.cwd, loopHookCall),
				{
					get registry() {
						return registry;
					},
					initialActiveToolNames: toolSelection.initialActiveToolNames,
					allowedToolNames: toolSelection.filters.allowedToolNames,
					resources: services.resourceLoader,
				},
			),
			dispose: async () => {
				// Stale first, as a session disposes: a close that fails must not leave the contexts usable.
				runtime.extensionRunner.invalidate("This loopless runtime was disposed.");
				// Both closes run to the end; the first failure is then reported to the caller.
				const closed = await Promise.allSettled([dispatcher.dispose(), toolChild?.close()]);
				const failure = closed.find((outcome) => outcome.status === "rejected");
				if (failure !== undefined) throw failure.reason;
			},
		};
	};
}
