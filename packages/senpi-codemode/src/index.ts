import type { ExtensionContext } from "@code-yeongyu/senpi";
import type { AgentExecuteTool } from "./bridges/agent-bridge.ts";
import type { EvalSchemaToolInfo } from "./bridges/schema-bridge.ts";
import { type CompletionRequest, type CompletionResult, createCompletionHandler } from "./completion/handler.ts";
import { resolveRetainedImagesBytes, resolveRetainedResultsBytes } from "./config/memory-settings.ts";
import {
	defaultCodemodeSettings,
	resolveForegroundWindowSeconds,
	resolveHardLimitSeconds,
	resolveMaxDetachedCells,
	resolveRunBudgetSeconds,
} from "./config/settings.ts";
import { registerEvalCellsRpc } from "./extension/eval-cells-rpc.ts";
import { type EvalNotificationContent, EvalNotifier } from "./extension/eval-notifier.ts";
import { EVAL_CELLS_STATUS_KEY } from "./extension/eval-status.ts";
import { EvalStatusTicker } from "./extension/eval-status-ticker.ts";
import { hostLine, modelIdFrom } from "./extension/host-facts.ts";
import { activeKernelPreludes, evalDescriptionKey, promptKernelPreludes } from "./extension/kernel-preludes.ts";
import { evalOnlyToolNames } from "./extension/reachable-tools.ts";
import { registerRemovedToolHints } from "./extension/removed-tool-hints.ts";
import {
	createExecuteTool,
	createRuntime,
	enabledLanguagesFrom,
	type SessionRuntime,
} from "./extension/runtime-factory.ts";
import { jsRuntimeInfo } from "./extension/runtime-info.ts";
import type { CodemodeSessionManager, CreateCodemodeSessionManagerOptions } from "./extension/session-manager.ts";
import { SessionManagerProxy } from "./extension/session-manager-proxy.ts";
import { activeBunSkillPath, registerBunSkillContribution } from "./extension/skill-contribution.ts";
import { isReloadShutdownEvent, StartRecovery, withStartRecovery } from "./extension/start-recovery.ts";
import { WAKE_SOURCE_STATE_EVENT, type WakeSourceState } from "./extension/wake-source-state.ts";
import { HandleRegistry } from "./handles/handle-registry.ts";
import type { KernelToolsCapability } from "./kernels/js/kernel-tools-types.ts";
import { EvalDetachedCellManager, type EvalDetachedCellStatusEntry } from "./tool/detached-cell-manager.ts";
import {
	EVAL_EXECUTION_EVENT,
	type EvalExecutionEventPayload,
	toEvalExecutionRpcPayload,
} from "./tool/eval-execution-event.ts";
import { createEvalTool } from "./tool/eval-tool.ts";
import { renderEvalCall, renderEvalResult } from "./tool/render.ts";
import type { NestedToolRenderers } from "./tool/tool-widgets.ts";
import { observeModelWrites } from "./written-files/model-writes.ts";

// session_before_switch / session_before_fork are veto points another extension can cancel, so they never
// tear the runtime down; a switch or fork that goes ahead emits session_shutdown before the old session ends.
const SESSION_LIFECYCLE_EVENTS = ["session_start", "session_shutdown"] as const;

type SessionLifecycleEvent = (typeof SESSION_LIFECYCLE_EVENTS)[number];

type CodemodeEvent =
	| SessionLifecycleEvent
	| "session_stop"
	| "model_select"
	| "turn_start"
	| "tool_call_ready"
	| "tool_execution_end";

export interface CodemodeExtensionAPI {
	registerTool(tool: ReturnType<typeof createEvalTool>): void;
	registerRemovedToolHint(name: string, hint: string): void;
	on(event: CodemodeEvent | "resources_discover", handler: (event: unknown, ctx: ExtensionContext) => unknown): void;
	executeTool: AgentExecuteTool;
	/** Present only while a live JavaScript eval owns the host-tool context. */
	kernelTools?: KernelToolsCapability;
	getActiveTools(): string[];
	getAllTools(): readonly EvalSchemaToolInfo[];
	sendMessage(
		message: { customType: string; content: EvalNotificationContent; display: boolean },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;
	/** True on a hand whose loop runs elsewhere (senpi H3); a host without it is never one. */
	isLoopRemote?(): boolean;
	/** Optional host event bus; a host without one turns extension event emission into a harmless no-op. */
	events?: { emit(name: string, data: unknown): void };
	/** Optional host RPC surface for forwarding extension-owned events to connected clients. */
	rpc?: {
		emit(name: string, data: unknown): void;
		handle?(name: string, handler: (data: unknown) => unknown | Promise<unknown>): void;
	};
}

export interface SenpiCodemodeOptions {
	readonly createSessionManager?: (
		options: CreateCodemodeSessionManagerOptions,
	) => CodemodeSessionManager | Promise<CodemodeSessionManager>;
	readonly complete?: (request: CompletionRequest, ctx: ExtensionContext) => Promise<CompletionResult>;
	/** Injectable clock for detached-cell elapsed labels; defaults to Date.now. */
	readonly now?: () => number;
}

/**
 * The row renderers registered tools bring, so a nested `tool.<name>()` call in a cell is drawn like its direct row
 * (oh-my-openagent#12994). The registry is read once per eval result render, on the first lookup, not per nested call
 * and frame; nothing while the runtime cannot be read yet.
 */
function registeredRenderers(pi: CodemodeExtensionAPI): (toolName: string) => NestedToolRenderers | undefined {
	let byName: ReadonlyMap<string, NestedToolRenderers> | undefined;
	return (toolName) => {
		if (byName === undefined) {
			try {
				byName = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
			} catch {
				return undefined;
			}
		}
		return byName.get(toolName);
	};
}

/** Whether the session registry holds `monitor`; false when the runtime cannot be read yet. */
function monitorIsRegistered(pi: CodemodeExtensionAPI): boolean {
	try {
		return pi.getAllTools().some((tool) => tool.name === "monitor");
	} catch {
		return false;
	}
}

export default function senpiCodemode(pi: CodemodeExtensionAPI, options: SenpiCodemodeOptions = {}): void {
	const manager = new SessionManagerProxy();
	const complete = options.complete ?? ((request, ctx) => createCompletionHandler()(ctx)(request));
	const renderers = {
		renderCall: renderEvalCall,
		renderResult: (...[result, options, theme, context]: Parameters<typeof renderEvalResult>) =>
			renderEvalResult(result, options, theme, context, registeredRenderers(pi)),
	};
	const bunSkillPath = activeBunSkillPath();
	let activeRuntime: SessionRuntime | undefined;
	let activeModelId: string | undefined;
	let activeContext: ExtensionContext | undefined;
	let activeCells: EvalDetachedCellManager | undefined;
	let activeHandles: HandleRegistry | undefined;
	registerEvalCellsRpc(pi.rpc, () => activeCells);
	let promptDocsKey = "";
	const notifier = new EvalNotifier({
		sendMessage: (message, notifyOptions) => pi.sendMessage(message, notifyOptions),
		getContext: () => activeContext,
		getMode: () => "wake",
		loopRemote: () => pi.isLoopRemote?.() === true,
	});
	const statusTicker = new EvalStatusTicker({
		...(options.now === undefined ? {} : { now: options.now }),
		render: (status) => {
			const ctx = activeContext;
			if (ctx?.ui?.setStatus === undefined) return;
			const theme = ctx.ui.theme;
			ctx.ui.setStatus(
				EVAL_CELLS_STATUS_KEY,
				status === undefined || ctx.mode !== "tui" || theme === undefined
					? status
					: theme.bg("selectedBg", theme.fg("text", status)),
			);
		},
	});
	const showDetachedCells =
		(live: boolean) =>
		(entries: readonly EvalDetachedCellStatusEntry[]): void => {
			statusTicker.sync(entries, live);
		};
	const emitWakeSourceState = (state: WakeSourceState): void => {
		// Same dual publication as the settle payload below: the in-process bus
		// feeds the TUI footer, the rpc channel feeds out-of-process consumers.
		pi.rpc?.emit(WAKE_SOURCE_STATE_EVENT, state);
		pi.events?.emit(WAKE_SOURCE_STATE_EVENT, state);
	};
	const recovery = new StartRecovery(async (event, ctx) => await startSession(event, ctx));
	let latestEvalExecute: ReturnType<typeof createEvalTool>["execute"] | undefined;
	const registerEvalForRuntime = (
		runtime: SessionRuntime,
		modelId: string | undefined,
		cellManager: EvalDetachedCellManager,
		handles: HandleRegistry,
	): void => {
		const onCellSettled = (payload: EvalExecutionEventPayload): void => {
			if (activeCells !== cellManager) return;
			pi.rpc?.emit(EVAL_EXECUTION_EVENT, toEvalExecutionRpcPayload(payload));
			pi.events?.emit(EVAL_EXECUTION_EVENT, payload);
		};
		// `listTools` below survives because it is lazy; this read is eager, and the loader's
		// action methods throw while extensions are still loading (the bundled codemode path
		// reaches this before the runtime is bound). An unreadable registry means "do not teach
		// a tool we cannot confirm"; session_start / model_select re-register once it is live.
		const monitor = monitorIsRegistered(pi);
		const preludes = promptKernelPreludes(pi);
		const evalOnlyTools = evalOnlyToolNames(pi);
		promptDocsKey = evalDescriptionKey(preludes, evalOnlyTools);
		const evalTool = createEvalTool({
			enabledLanguages: runtime.enabledLanguages,
			kernelManager: manager,
			cellTimeoutSeconds: runtime.settings.cellTimeoutSeconds,
			foregroundWindowSeconds: resolveForegroundWindowSeconds(runtime.settings),
			runBudgetSeconds: resolveRunBudgetSeconds(runtime.settings),
			hardLimitSeconds: resolveHardLimitSeconds(runtime.settings),
			executeTool: runtime.executeTool,
			executeToolFor: runtime.executeTool.forInvocation,
			listTools: () => pi.getAllTools(),
			complete,
			settings: runtime.settings,
			artifactsDir: runtime.artifactsDir,
			...(runtime.pythonEnvironments === undefined ? {} : { pythonEnvironments: runtime.pythonEnvironments }),
			jsEnvironments: runtime.jsEnvironments,
			cellManager,
			handles,
			writtenFiles: runtime.writtenFiles,
			executionTracker: manager,
			onCellSettled,
			renderers,
			monitor,
			spawns: runtime.spawns,
			spawnDefaultAgent: runtime.settings.taskTools.task,
			hostLine: hostLine(),
			runtimes: runtime.runtimes,
			kernelPreludes: () => activeKernelPreludes(pi),
			promptKernelPreludes: preludes,
			evalOnlyTools,
			...(bunSkillPath === undefined ? {} : { bunSkillPath }),
			...(modelId === undefined ? {} : { modelId }),
		});
		latestEvalExecute = evalTool.execute;
		pi.registerTool(withStartRecovery(recovery, evalTool, () => latestEvalExecute ?? evalTool.execute));
	};
	const dropRuntime = async (): Promise<void> => {
		const cells = activeCells;
		const handles = activeHandles;
		activeRuntime = undefined;
		activeModelId = undefined;
		activeCells = undefined;
		activeHandles = undefined;
		statusTicker.stop();
		// Fail every saved handle closed before the kernels go: a late wait() must never reach a successor generation.
		handles?.dispose();
		await cells?.dispose();
		activeContext = undefined;
		await manager.dispose();
	};
	const startupExecuteTool = createExecuteTool(pi);
	pi.registerTool(
		withStartRecovery(
			recovery,
			createEvalTool({
				enabledLanguages: { py: true, js: true, rb: true, jl: true },
				kernelManager: manager,
				cellTimeoutSeconds: defaultCodemodeSettings.cellTimeoutSeconds,
				foregroundWindowSeconds: resolveForegroundWindowSeconds(defaultCodemodeSettings),
				runBudgetSeconds: resolveRunBudgetSeconds(defaultCodemodeSettings),
				hardLimitSeconds: resolveHardLimitSeconds(defaultCodemodeSettings),
				executeTool: startupExecuteTool,
				executeToolFor: startupExecuteTool.forInvocation,
				listTools: () => pi.getAllTools(),
				complete,
				settings: defaultCodemodeSettings,
				cellManager: new EvalDetachedCellManager({
					notifier,
					maxDetachedCells: resolveMaxDetachedCells(defaultCodemodeSettings),
					retainedResultsBytes: resolveRetainedResultsBytes(defaultCodemodeSettings),
					hardLimitSeconds: resolveHardLimitSeconds(defaultCodemodeSettings),
					runBudgetSeconds: resolveRunBudgetSeconds(defaultCodemodeSettings),
					onStatusChange: showDetachedCells(defaultCodemodeSettings.statusTicker),
					onWakeSourceState: emitWakeSourceState,
					...(options.now === undefined ? {} : { now: options.now }),
				}),
				executionTracker: manager,
				renderers,
				// The baseline tool is registered before extensions such as monitor load.
				monitor: false,
				hostLine: hostLine(),
				runtimes: { js: jsRuntimeInfo() },
				...(bunSkillPath === undefined ? {} : { bunSkillPath }),
			}),
		),
	);
	registerRemovedToolHints(pi);
	registerBunSkillContribution(pi);
	observeModelWrites(
		(event, handler) => pi.on(event, handler),
		() => activeRuntime?.writtenFiles,
	);

	const startSession = async (event: unknown, ctx: ExtensionContext): Promise<void> => {
		const previousCells = activeCells;
		const previousHandles = activeHandles;
		activeCells = undefined;
		activeHandles = undefined;
		previousHandles?.dispose();
		await previousCells?.dispose();
		const generation = manager.beginReplacement();
		const handles = new HandleRegistry({ ownerSessionId: ctx.sessionManager.getSessionId() });
		const runtime = await createRuntime(pi, ctx, event, complete, options, handles);
		const replaced = await manager.replace(generation, runtime.manager);
		if (!replaced) {
			handles.dispose();
			return;
		}
		notifier.reset();
		activeContext = ctx;
		const cellManager = new EvalDetachedCellManager({
			artifactsDir: runtime.artifactsDir,
			notifier,
			maxDetachedCells: resolveMaxDetachedCells(runtime.settings),
			retainedResultsBytes: resolveRetainedResultsBytes(runtime.settings),
			retainedImagesBytes: resolveRetainedImagesBytes(runtime.settings),
			hardLimitSeconds: resolveHardLimitSeconds(runtime.settings),
			runBudgetSeconds: resolveRunBudgetSeconds(runtime.settings),
			onStatusChange: showDetachedCells(runtime.settings.statusTicker),
			onWakeSourceState: emitWakeSourceState,
			registerRunJob: (job) => ctx.registerRunBackgroundJob?.(job) ?? (() => {}),
			...(options.now === undefined ? {} : { now: options.now }),
		});
		activeCells = cellManager;
		activeHandles = handles;
		// The goal builtin clears its per-session counts at session_start; re-publish our snapshot.
		cellManager.publishWakeSourceState();
		activeRuntime = runtime;
		activeModelId = ctx.model?.id;
		registerEvalForRuntime(runtime, activeModelId, cellManager, handles);
	};
	pi.on("session_start", async (event, ctx) => await recovery.runStart(event, ctx));
	pi.on("session_shutdown", async (event) => {
		if (isReloadShutdownEvent(event)) recovery.sessionReloadShutdown();
		else recovery.sessionEnded();
		await dropRuntime();
	});
	// A full stop (oh-my-openagent#14390) ends every detached cell, so no background cell keeps spawning children or
	// wakes the stopped session with its completion notice. The kernels stay: they hold state, not running work.
	pi.on("session_stop", async () => {
		const outcomes =
			(await activeCells?.stopAllDetached("Session stopped; detached eval cell cancelled", { notice: "none" })) ??
			[];
		if (outcomes.length === 0) return undefined;
		const item = ({ cellId, summary }: { cellId: string; summary?: string }) => ({
			kind: "eval_cell",
			id: cellId,
			label: summary ?? cellId,
		});
		return {
			stopped: outcomes.filter((outcome) => outcome.error === undefined).map(item),
			failed: outcomes
				.filter((outcome) => outcome.error !== undefined)
				.map((outcome) => ({
					...item(outcome),
					reason: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
				})),
		};
	});
	pi.on("model_select", async (event, ctx) => {
		activeContext = ctx;
		const runtime = activeRuntime;
		if (runtime === undefined) return;
		const modelId = modelIdFrom(event);
		if (modelId === undefined || modelId === activeModelId) return;
		activeModelId = modelId;
		const cellManager = activeCells;
		const handles = activeHandles;
		if (cellManager === undefined || handles === undefined) return;
		registerEvalForRuntime(runtime, modelId, cellManager, handles);
	});
	// Tool activation has no event of its own; the next turn re-documents a changed contribution or eval-only set.
	pi.on("turn_start", async () => {
		const runtime = activeRuntime;
		const cellManager = activeCells;
		const handles = activeHandles;
		if (runtime === undefined || cellManager === undefined || handles === undefined) return;
		if (evalDescriptionKey(promptKernelPreludes(pi), evalOnlyToolNames(pi)) === promptDocsKey) return;
		registerEvalForRuntime(runtime, activeModelId, cellManager, handles);
	});
}

export {
	KERNEL_TOOLS_CAPABILITIES,
	KERNEL_TOOLS_UNSUPPORTED,
	type KernelToolDescriptor,
	type KernelToolHostDenial,
	type KernelToolHostDenialReason,
	type KernelToolsCapabilities,
	type KernelToolsCapability,
	type KernelToolsDescribeResult,
	type KernelToolsHostScope,
	type KernelToolsInvokeOptions,
	type KernelToolsInvokeRequest,
	type KernelToolsInvokeScope,
} from "./kernels/js/kernel-tools-types.ts";
export { enabledLanguagesFrom };
