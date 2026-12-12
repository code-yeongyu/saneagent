/**
 * Extension runner - executes extensions and manages their lifecycle.
 */

import { basename } from "node:path";
import { openTimingEnabled, startOpenTimer } from "../open-timing.ts";
import { SecretInputUnavailableError } from "./secret-input.ts";
import type { ExtensionRpcRequestContext } from "./rpc-context.ts";
import { readObservableExtensionState, requestExtensionRpc } from "./rpc-request.ts";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { localDeviceFiles } from "@earendil-works/pi-agent-core/node";
import type { Api, ImageContent, Model, Provider, ProviderHeaders } from "@earendil-works/pi-ai";
import type { KeyId } from "@earendil-works/pi-tui";
import { getAgentDir } from "../../config.ts";
import { type Theme, theme } from "../../modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import type { ResourceDiagnostic } from "../diagnostics.ts";
import type { DiscoveredResourceEntry } from "../discovered-resource-scope.ts";
import type { DynamicSystemPromptPart, PromptSurface } from "../dynamic-prompt/build.ts";
import {
	createEventBus,
	type EventBus,
	EXTENSION_RPC_EVENT_CHANNEL,
	EXTENSION_RPC_SUBSCRIBED_CHANNEL,
	type ExtensionRpcEvent,
} from "../event-bus.ts";
import { type InputOrigin, inputAttributionOf, inputOriginOf } from "../input-origin.ts";
import type { InstructionScope } from "../instruction-scope.ts";
import type { KeybindingsConfig } from "../keybindings.ts";
import { inheritMcpMrtrPresentation } from "../mcp-mrtr-presentations.ts";
import type { NamedMemoryReporter } from "../memory-report/memory-report-registry.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { ScopedModel } from "../model-resolver.ts";
import { bindQuestionInput } from "../question-input.ts";
import { grantHolds, SESSION_GRANT } from "../session-grants.ts";
import type { ReadonlySessionManager, SessionManager } from "../session-manager.ts";
import {
	DEFAULT_EXTENSION_EVENT_HANDLER_TIMEOUT_MS,
	DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS,
	DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
	DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS,
	DEFAULT_SESSION_SHUTDOWN_QUIT_BUDGET_MS,
	SettingsManager,
} from "../settings-manager.ts";
import type { BuildSystemPromptOptions } from "../system-prompt.ts";
import type { VirtualModelDefinition } from "../virtual-models.ts";
import { goalFilePath } from "./builtin/goal/persistence.ts";
import { goalStoreRef } from "./builtin/goal/store-ref.ts";
import { disableServerSearch } from "./builtin/server-search-fallback.ts";
import { dispatchContextMessages } from "./context-dispatch.ts";
import { EXTENSION_EVENT_PLACEMENT } from "./event-placement.ts";
import { reclaimRunnerHandles, registerRunnerExtensions, reopenRunnerHandles } from "./extension-handle-ledger.ts";
import {
	type BudgetedSequence,
	type ExtensionHandlerBudget,
	type ExtensionHandlerStall,
	type HandlerStopVerdict,
	HeldHandlerWaits,
	runBudgetedHandler,
	runBudgetedSequence,
} from "./handler-budget.ts";
import { recordExtensionFailure } from "./error-notice.ts";
import { activeKernelToolInvoker, activeKernelTools, type ExtensionKernelTools } from "./kernel-tools-context.ts";
import { drainPendingProviderRegistrations } from "./loader.ts";
import { emitReportedToolResult, type ReportedToolResult } from "./reported-tool-result.ts";
import { startShutdownHandlersOnRetirement } from "./retirement-shutdown.ts";
import { runSessionMoveHandlers, type SessionMoveEmission, type SessionMoveFailure } from "./session-move-emit.ts";
import { runSessionStopHandlers } from "./session-stop-emit.ts";
import type { RuntimeUiBroker } from "../runtime/ui-broker.ts";
import { isPresentationOnly } from "./ui-presentation.ts";
import { SessionStartTurnGate } from "./session-start-turn-gate.ts";
import { QuitDeadline, type QuitHandlerBudget, type SessionShutdownBudget } from "./shutdown-quit-budget.ts";
import { StaleExtensionContextError } from "./stale-context-error.ts";
import type {
	AgentBeforeSettleEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	BeforeProviderHeadersEvent,
	BeforeProviderRequestEvent,
	BoundaryContextPreview,
	BoundaryResult,
	CompactOptions,
	ContextEvent,
	ContextUsage,
	ContextWithSystemEvent,
	EntryRenderer,
	EntryRendererOptions,
	ExecuteToolOptions,
	Extension,
	ExtensionActions,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	GetAllToolsHandler,
	ExtensionError,
	ExtensionEvent,
	ExtensionFlag,
	ExtensionMode,
	ExtensionAPI,
	ExtensionRuntime,
	ExtensionSessionFacts,
	ExtensionShortcut,
	ExtensionToolContext,
	ExtensionUIContext,
	InputAttribution,
	InputEvent,
	InputEventResult,
	InputSource,
	LoadExtensionsResult,
	MarkdownTransformer,
	MessageEndEvent,
	MessageEndEventResult,
	MessageRenderer,
	ModelSelectEvent,
	ModelSelectEventResult,
	OffloadOptions,
	ProjectTrustContext,
	ProjectTrustEvent,
	ProviderLoginStartEvent,
	ProjectTrustEventResult,
	ProviderConfig,
	ProviderRequestPreparation,
	RefreshToolsHandler,
	RegisteredChildModule,
	RegisteredCommand,
	RegisteredMcpServerDeclaration,
	RegisteredTool,
	ReplacedSessionContext,
	ResolvedCommand,
	ResourceDiscoverEntry,
	ResourcesDiscoverEvent,
	ResourcesDiscoverResult,
	SendMessageReceipt,
	ServiceTier,
	SessionBeforeCompactResult,
	SessionCompactRequestedResult,
	SessionBeforeForkResult,
	SessionBeforeReloadResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionBoundaryDraft,
	SessionShutdownEvent,
	SessionStopEvent,
	SessionStopReport,
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
	ToolResultEventResult,
	TurnEndEvent,
	UIPromptKind,
	UserBashEvent,
	UserBashEventResult,
} from "./types.ts";
import { type ExtensionRuntimeContext, RUNTIME_EXTENSION_PATH } from "./types.ts";
import { extensionFailureFields } from "./user-facing-error.ts";
import { isProviderRequestRefusal } from "./provider-request-refusal.ts";
import {
	servesForwardedHandler,
	toolEventHandlers,
	type ToolEventDispatchOptions,
	twoSidedExtensions,
} from "./two-sided-forwarding.ts";
import { narrowSkillAllowList } from "../skill-allow-list.ts";
import { combinedToolCallSignal } from "./tool-call-signal.ts";
import { ToolCallWork } from "./tool-call-work.ts";
import { toolResultHandlerTimeoutMs, waitForToolHook } from "./tool-hook-wait.ts";

const RUNTIME_CONTEXT_MEMBERS: ReadonlySet<string> = new Set<keyof ExtensionRuntimeContext>([
	"offload",
	"ui",
	"mode",
	"hasUI",
	"cwd",
	"agentDir",
	"loadedExtensionPaths",
	"modelRegistry",
	"isProjectTrusted",
	"refreshProjectTrust",
	"kernelTools",
	"evalHandleHost",
	"resolveSecretForFill",
	"shutdown",
	"getLookAtSettings",
	"getAskUserSettings",
	"getImageSettings",
	"getRegisteredMcpServers",
	"extensionConnectsMcpServers",
	"signal",
]);

/** Session identity a context of a runner without a session does not have; dispatchers treat its absence as context-free. */
const SESSION_IDENTITY_MEMBERS = new Set(["sessionManager", "goalStoreFile"]);

/** What a runner without a session sees of the loop during one loop-hook call on a hand (S33); read-only. */
export interface LoopHookCallFacts {
	readonly sessionManager: ReadonlySessionManager;
	readonly signal: AbortSignal;
	isIdle(): boolean;
	/** `pi.sendMessage` from the call's work: the hand carries the message back to the loop, which sends it there. */
	sendMessage(...args: Parameters<ExtensionRuntime["sendMessage"]>): void;
	/** `ctx.ui.notify` during the call: the hand carries the notice back to the loop, which shows it there. */
	notify(...args: Parameters<ExtensionUIContext["notify"]>): void;
	/** `pi.appendEntry` from the call's work: the loop appends the entry to its own session (session port, write). */
	appendEntry(...args: Parameters<ExtensionRuntime["appendEntry"]>): void;
	/** `pi.sendUserMessage` from the call's work: the loop sends it as its own session's (session port, write). */
	sendUserMessage(...args: Parameters<ExtensionRuntime["sendUserMessage"]>): void;
	/** `ctx.hasPendingMessages()` during the call: whether this call has sent a user message the loop will deliver. */
	hasPendingMessages(): boolean;
}

/**
 * Where a hand runtime's loop-side effects from work outside any live loop-hook call go (brain/hand split H3): to the
 * brain that owns the runtime's scope, as durable wakes, delivered there as a local session would deliver them.
 */
export interface LoopWakeRoute {
	sendMessage(...args: Parameters<ExtensionRuntime["sendMessage"]>): void;
	sendUserMessage(...args: Parameters<ExtensionAPI["sendUserMessage"]>): void;
	appendEntry(...args: Parameters<ExtensionRuntime["appendEntry"]>): void;
	notify(...args: Parameters<ExtensionUIContext["notify"]>): void;
}

/** The hand's UI, except `notify`, which a loop-hook call carries back to the loop's UI. */
function withLoopNotices(ui: ExtensionUIContext, notify: LoopHookCallFacts["notify"]): ExtensionUIContext {
	return new Proxy(ui, {
		get: (target, property) => {
			if (property === "notify") return notify;
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function loopSideUnbound(member: string): Error {
	return new Error(`${member} is loop-side and not bound: this extension runtime has no session`);
}

/**
 * Narrow a context of a runner without a session to its runtime members (senpi#5223), plus `boundMembers`: runtime
 * facts the runner's host bound itself (S27a), which a runner without a session would otherwise answer with defaults.
 */
function withoutSession(context: ExtensionContext, boundMembers: ReadonlySet<string>): void {
	for (const key of Reflect.ownKeys(context)) {
		if (typeof key !== "string" || RUNTIME_CONTEXT_MEMBERS.has(key) || boundMembers.has(key)) continue;
		if (SESSION_IDENTITY_MEMBERS.has(key)) {
			Reflect.deleteProperty(context, key);
			continue;
		}
		Object.defineProperty(context, key, {
			configurable: true,
			enumerable: true,
			get() {
				throw loopSideUnbound(key);
			},
		});
	}
}

export { ExtensionRpcRequestNotFoundError, ObservableReadError } from "./rpc-request.ts";

// Extension shortcuts compete with canonical keybinding ids from keybindings.json.
// Only editor-global shortcuts are reserved here. Picker-specific bindings are not.
const RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS = [
	"app.interrupt",
	"app.clear",
	"app.exit",
	"app.suspend",
	"app.thinking.cycle",
	"app.model.cycleForward",
	"app.model.cycleBackward",
	"app.model.select",
	"app.tools.expand",
	"app.thinking.toggle",
	"app.editor.external",
	"app.message.copy",
	"app.message.followUp",
	"tui.input.submit",
	"tui.select.confirm",
	"tui.select.cancel",
	"tui.input.copy",
	"tui.editor.deleteToLineEnd",
] as const;

type BuiltInKeyBindings = Partial<Record<KeyId, { keybinding: string; restrictOverride: boolean }>>;

const buildBuiltinKeybindings = (resolvedKeybindings: KeybindingsConfig): BuiltInKeyBindings => {
	const builtinKeybindings = {} as BuiltInKeyBindings;
	for (const [keybinding, keys] of Object.entries(resolvedKeybindings)) {
		if (keys === undefined) continue;
		const keyList = Array.isArray(keys) ? keys : [keys];
		const restrictOverride = (RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS as readonly string[]).includes(keybinding);
		for (const key of keyList) {
			const normalizedKey = key.toLowerCase() as KeyId;
			// If multiple actions bind the same key, the reserved action wins so extensions
			// remain blocked by reserved shortcuts regardless of iteration order.
			const existing = builtinKeybindings[normalizedKey];
			if (existing?.restrictOverride && !restrictOverride) continue;
			builtinKeybindings[normalizedKey] = {
				keybinding,
				restrictOverride,
			};
		}
	}
	return builtinKeybindings;
};

function isUserBashEventResult(value: unknown): value is UserBashEventResult {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	const hasOperations = candidate.operations !== undefined;
	const hasResult = candidate.result !== undefined;
	if (hasOperations === hasResult) return false;

	if (hasOperations) {
		const operations = candidate.operations;
		if (typeof operations !== "object" || operations === null) return false;
		return typeof (operations as Record<string, unknown>).exec === "function";
	}

	const result = candidate.result;
	if (typeof result !== "object" || result === null) return false;
	const resultRecord = result as Record<string, unknown>;
	return (
		typeof resultRecord.output === "string" &&
		"exitCode" in resultRecord &&
		(resultRecord.exitCode === undefined || typeof resultRecord.exitCode === "number") &&
		typeof resultRecord.cancelled === "boolean" &&
		typeof resultRecord.truncated === "boolean" &&
		(resultRecord.fullOutputPath === undefined || typeof resultRecord.fullOutputPath === "string")
	);
}

/** Combined result from all before_agent_start handlers */
interface BeforeAgentStartCombinedResult {
	messages?: NonNullable<BeforeAgentStartEventResult["message"]>[];
	systemPrompt?: string;
	/** Leading part of `systemPrompt` no volatile handler changed; absent when every change was stable (senpi#4447). */
	systemPromptStablePrefix?: string;
}

/** Characters at the start of `before` that `after` keeps. */
function sharedPrefixLength(before: string, after: string): number {
	if (after.startsWith(before)) return before.length;
	const limit = Math.min(before.length, after.length);
	let index = 0;
	while (index < limit && before.charCodeAt(index) === after.charCodeAt(index)) index++;
	return index;
}

/**
 * Events handled by the generic emit() method.
 * Events with dedicated emitXxx() methods are excluded for stronger type safety.
 */
type RunnerEmitEvent = Exclude<
	ExtensionEvent,
	| ToolCallEvent
	| ProjectTrustEvent
	| ToolResultEvent
	| UserBashEvent
	| ContextEvent
	| ContextWithSystemEvent
	| BeforeProviderRequestEvent
	| BeforeProviderHeadersEvent
	| BeforeAgentStartEvent
	| ModelSelectEvent
	| MessageEndEvent
	| ResourcesDiscoverEvent
	| InputEvent
	| TurnEndEvent
	| AgentBeforeSettleEvent
	| SessionStopEvent
>;

export { EXTENSION_EVENT_PLACEMENT, type ExtensionEventPlacement } from "./event-placement.ts";

type SessionBeforeEvent = Extract<
	RunnerEmitEvent,
	{
		type:
			| "session_before_switch"
			| "session_before_fork"
			| "session_before_reload"
			| "session_before_compact"
			| "session_before_tree";
	}
>;

type SessionBeforeEventResult =
	| SessionBeforeSwitchResult
	| SessionBeforeForkResult
	| SessionBeforeReloadResult
	| SessionBeforeCompactResult
	| SessionBeforeTreeResult;

type RunnerEmitResult<TEvent extends RunnerEmitEvent> = TEvent extends { type: "session_before_switch" }
	? SessionBeforeSwitchResult | undefined
	: TEvent extends { type: "session_before_fork" }
		? SessionBeforeForkResult | undefined
		: TEvent extends { type: "session_before_reload" }
			? SessionBeforeReloadResult | undefined
			: TEvent extends { type: "session_before_compact" }
				? SessionBeforeCompactResult | undefined
				: TEvent extends { type: "session_before_tree" }
					? SessionBeforeTreeResult | undefined
					: TEvent extends { type: "session_compact_requested" }
						? SessionCompactRequestedResult | undefined
						: undefined;

export type ExtensionErrorListener = (error: ExtensionError) => void;

function boundedToolHookStatusMessage(message: string): string {
	return message.length <= 79 ? message : `${message.slice(0, 76)}...`;
}

function sanitizedToolHookStatusMessage(message: string): string {
	return boundedToolHookStatusMessage(
		stripAnsi(message)
			.replace(/[\r\n\t]+/g, " ")
			.replace(/[\u0000-\u001f\u007f]+/g, "")
			.replace(/\s+/g, " ")
			.trim(),
	);
}

export type ExtensionToolHookName = "PreToolUse" | "PostToolUse";
export type ExtensionToolHookLifecycleStatus = "completed" | "blocked" | "failed";

type ExtensionToolHookLifecycleEventBase = {
	type: "tool_hook_status";
	hookRunId: string;
	hookName: ExtensionToolHookName;
	toolName: string;
	toolCallId: string;
	extensionPath: string;
	statusMessage: string;
	startedAt: number;
};

export type ExtensionToolHookLifecycleEvent =
	| (ExtensionToolHookLifecycleEventBase & {
			phase: "start";
	  })
	| (ExtensionToolHookLifecycleEventBase & {
			phase: "update";
	  })
	| (ExtensionToolHookLifecycleEventBase & {
			phase: "end";
			completedAt: number;
			status: ExtensionToolHookLifecycleStatus;
			errorMessage?: string;
	  });

export type ExtensionToolHookLifecycleObserver = (event: ExtensionToolHookLifecycleEvent) => void;

type BoundaryBaseEvent =
	| Omit<TurnEndEvent, "entries" | "continue" | "context">
	| Omit<AgentBeforeSettleEvent, "entries" | "continue" | "context">;

interface BoundaryDispatchResult {
	entries: SessionBoundaryDraft[];
	continue: boolean;
	context: BoundaryContextPreview;
	valid: boolean;
}

export type NewSessionHandler = (options?: {
	parentSession?: string;
	setup?: (sessionManager: SessionManager) => Promise<void>;
	withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
}) => Promise<{ cancelled: boolean }>;

export type ForkHandler = (
	entryId: string,
	options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
) => Promise<{ cancelled: boolean }>;

export type NavigateTreeHandler = ExtensionCommandContextActions["navigateTree"];

export type EditUserMessageHandler = ExtensionCommandContextActions["editUserMessage"];

export type EditAssistantMessageHandler = (
	entryId: string,
	text: string,
	options?: { summarize?: boolean; customInstructions?: string; expectedLeafId?: string },
) => Promise<{ cancelled: boolean; unchanged?: boolean; entryId?: string }>;

export type SwitchSessionHandler = (
	sessionPath: string,
	options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
) => Promise<{ cancelled: boolean }>;

export type ReloadHandler = () => Promise<void>;

export type ShutdownHandler = () => void;

/**
 * Agent lifecycle events the session awaits on its serial event queue before it persists a turn (senpi#3650).
 * Their handlers observe; none may hold the queue indefinitely, so each runs under the host's event handler budget.
 */
const QUEUED_LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
	"agent_start",
	"agent_end",
	"agent_settled",
	"turn_start",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

/** Lifecycle events a tool call emits: their handlers are work started inside that call (senpi#5470). */
const isToolCallEvent = (type: string): boolean => type.startsWith("tool_execution_");

const UNBOUNDED_HANDLER_BUDGET: ExtensionHandlerBudget = { warnMs: 0, timeoutMs: 0 };

/**
 * Helper function to emit session_shutdown event to extensions.
 * Returns true if the event was emitted, false if there were no handlers.
 *
 * Each handler runs under the host's shutdown budget (see
 * `ExtensionRunner.emit`), so a hung extension cannot hold teardown hostage.
 * Afterwards senpi closes the servers, sockets and timers an extension instance
 * still holds open (senpi#2292), with or without handlers.
 */
export async function emitSessionShutdownEvent(
	extensionRunner: ExtensionRunner,
	event: SessionShutdownEvent,
	options: { readonly processExit?: boolean } = {},
): Promise<boolean> {
	if (options.processExit && event.reason === "quit") extensionRunner.armProcessExitBudget();
	const emitted = extensionRunner.hasHandlers("session_shutdown");
	if (emitted) await extensionRunner.emit(event);
	reclaimRunnerHandles(extensionRunner);
	return emitted;
}

function snapshotEventHandlers(extensions: Extension[], event: ExtensionEvent["type"]) {
	return extensions.map((ext) => ({ ext, handlers: ext.handlers.get(event)?.slice() ?? [] }));
}

/**
 * A hand's dispatch of a hosted loop's request hooks (CK21): only the extensions `only` accepts, with the effective
 * model the loop sent and no headers (they never leave the loop's side).
 */
export interface HandRequestHookDispatch {
	readonly only: (extensionPath: string) => boolean;
	readonly model?: Model<Api>;
}

/** `before_agent_start` dispatch order: every handler in load order, then the `runLast` ones (senpi#4448). */
function beforeAgentStartDispatchOrder(extensions: Extension[]) {
	const snapshot = snapshotEventHandlers(extensions, "before_agent_start");
	const runsLast = (ext: Extension, handler: EventHandlerFn) => ext.runLastHandlers?.has(handler) === true;
	const isBuiltin = (ext: Extension) => ext.path.startsWith("<builtin:");
	const phase = (keep: (ext: Extension, handler: EventHandlerFn) => boolean) =>
		snapshot.map(({ ext, handlers }) => ({ ext, handlers: handlers.filter((handler) => keep(ext, handler)) }));
	// Builtin run-last handlers close the phase order, so MCP instructions stay last even after another
	// extension's run-last handler (senpi#4448).
	return [
		...phase((ext, handler) => !runsLast(ext, handler)),
		...phase((ext, handler) => runsLast(ext, handler) && !isBuiltin(ext)),
		...phase((ext, handler) => runsLast(ext, handler) && isBuiltin(ext)),
	];
}

type EventHandlerFn = NonNullable<ReturnType<Extension["handlers"]["get"]>>[number];
interface HandlerEntry {
	readonly path: string;
	readonly handler: EventHandlerFn;
}

/** The same snapshot as `snapshotEventHandlers`, in dispatch order, one entry per handler. */
function flattenHandlers(extensions: Extension[], event: ExtensionEvent["type"]): readonly HandlerEntry[] {
	return snapshotEventHandlers(extensions, event).flatMap(({ ext, handlers }) =>
		handlers.map((handler) => ({ path: ext.path, handler })),
	);
}

function entryAt(entries: readonly HandlerEntry[], index: number): HandlerEntry {
	const entry = entries[index];
	if (entry === undefined) throw new RangeError(`no extension handler at index ${index}`);
	return entry;
}

export async function emitProjectTrustEvent(
	extensionsResult: LoadExtensionsResult,
	event: ProjectTrustEvent,
	ctx: ProjectTrustContext,
): Promise<{ result?: ProjectTrustEventResult; errors: ExtensionError[] }> {
	const errors: ExtensionError[] = [];
	for (const { ext, handlers } of snapshotEventHandlers(extensionsResult.extensions, "project_trust")) {
		// A single extension may register multiple handlers for the same event.
		// The first project_trust handler that returns yes/no wins; undecided falls through.
		for (const handler of handlers) {
			try {
				const handlerResult = (await handler(event, ctx)) as ProjectTrustEventResult;
				if (handlerResult.trusted === "undecided") {
					continue;
				}
				return { result: handlerResult, errors };
			} catch (error) {
				errors.push({
					extensionPath: ext.path,
					event: event.type,
					...extensionFailureFields(error),
				});
			}
		}
	}
	return { errors };
}

// A fresh copy per read, so no handler can change the policy another handler or the runner sees.
function sessionFacts(grants: ReadonlySet<string> | undefined): ExtensionSessionFacts {
	return Object.freeze({ grants: grants === undefined ? undefined : new Set(grants) });
}

function createNoOpSessionSettings(): ExtensionContextActions["sessionSettings"] {
	const settings = SettingsManager.inMemory();
	return {
		getRetryFallbackSettings: () => settings.getRetryFallbackSettings(),
		setFallbackChain: async (key, entries) => {
			settings.setFallbackChain(key, [...entries]);
			await settings.flush();
		},
		removeFallbackChain: async (key) => {
			settings.removeFallbackChain(key);
			await settings.flush();
		},
		setModelFallbackEnabled: async (enabled) => {
			settings.setModelFallbackEnabled(enabled);
			await settings.flush();
		},
		setFallbackRevertPolicy: async (policy) => {
			settings.setFallbackRevertPolicy(policy);
			await settings.flush();
		},
		reload: () => settings.reload(),
		getFallbackStatus: () => undefined,
	};
}

export const noOpUIContext: ExtensionUIContext = {
	capabilities: { secretInput: true },
	select: async () => undefined,
	confirm: async () => false,
	input: async (_title, _placeholder, opts) => {
		if (opts?.signal?.aborted) return undefined;
		if (opts?.secret) throw new SecretInputUnavailableError("headless");
		return undefined;
	},
	notify: () => {},
	onTerminalInput: () => () => {},
	setStatus: () => {},
	setSubagentCost: () => {},
	setWorkingMessage: () => {},
	setWorkingVisible: () => {},
	setWorkingIndicator: () => {},
	setHiddenThinkingLabel: () => {},
	setWidget: () => {},
	setFooter: () => {},
	setHeader: () => {},
	setTitle: () => {},
	setProgramStatus: () => {},
	custom: async () => undefined as never,
	pasteToEditor: () => {},
	setEditorText: () => {},
	getEditorText: () => "",
	editor: async () => undefined,
	addAutocompleteProvider: () => {},
	setEditorComponent: () => {},
	getEditorComponent: () => undefined,
	get theme() {
		return theme;
	},
	getAllThemes: () => [],
	getTheme: () => undefined,
	setTheme: (_theme: string | Theme) => ({ success: false, error: "UI not available" }),
	getToolsExpanded: () => false,
	setToolsExpanded: () => {},
};

export class ExtensionRunner {
	/** Tool hook and tool event handlers started by the current run's tool calls (senpi#5470). */
	private toolCallWork = new ToolCallWork();
	private extensions: Extension[];
	private runtime: ExtensionRuntime;
	private uiContext: ExtensionUIContext;
	private uiBroker: RuntimeUiBroker | undefined;
	private readonly brokerUIContexts = new WeakMap<ExtensionUIContext, ExtensionUIContext>();
	private mode: ExtensionMode = "print";
	private cwd: string;
	private sessionManager: SessionManager | undefined;
	private modelRegistry: ModelRegistry;
	private eventBus: EventBus;
	private errorListeners: Set<ExtensionErrorListener> = new Set();
	private eventHandlerBudget: () => ExtensionHandlerBudget = () => UNBOUNDED_HANDLER_BUDGET;
	private handlerStallListener: ((stall: ExtensionHandlerStall) => void) | undefined;
	private handlerTurnScope: () => number = () => 0;
	private reportedInvalidHandlerBudget = false;
	private processExitRequestedAt: number | undefined;
	private readonly heldHandlerWaits = new HeldHandlerWaits();
	private getModel: () => Model<any> | undefined = () => undefined;
	private getServiceTier: () => ServiceTier | undefined = () => undefined;
	private getEffectiveServiceTier: () => ServiceTier | undefined = () => this.getServiceTier();
	private getScopedModels: () => readonly ScopedModel[] = () => [];
	private isIdleFn: () => boolean = () => true;
	private engineTurnsHeldFn: () => boolean = () => false;
	private noteHeldWakeFn: (source: string) => void = () => {};
	private pauseActions: Pick<ExtensionContextActions, "getPauseState" | "fenceRun" | "releaseRunFence"> = {};
	private registerRunBackgroundJobFn: ExtensionContextActions["registerRunBackgroundJob"];
	private questionInput: ExtensionContextActions["questionInput"];
	private personAnswerPending = false;
	// No bound session means no trust decision, which is untrusted (senpi#8324).
	private isProjectTrustedFn: () => boolean = () => false;
	private refreshProjectTrustFn: (() => Promise<boolean>) | undefined;
	private getSignalFn: () => AbortSignal | undefined = () => undefined;
	private waitForIdleFn: () => Promise<void> = async () => {};
	private abortFn: ExtensionContextActions["abort"] = () => {};
	private hasPendingMessagesFn: () => boolean = () => false;
	private hasQueuedPersonInputFn: () => boolean = () => false;
	private isCompactingFn: () => boolean = () => false;
	private checkReloadVetoFn: ExtensionContextActions["checkReloadVeto"];
	private getContextUsageFn: () => ContextUsage | undefined = () => undefined;
	private getCompactionModelFn: ExtensionContextActions["getCompactionModel"];
	private getCompactionSettingsFn: ExtensionContextActions["getCompactionSettings"] = () => ({
		enabled: true,
		reserveTokens: 16384,
		keepRecentTokens: 20000,
	});
	private getPromptCacheSafeWaitSecondsFn: () => number | undefined = () => undefined;
	private getPromptCacheGoalBackstopMaxSecondsFn: () => number = () => 270;
	private getPromptCacheKeepAliveSettingsFn: NonNullable<ExtensionContextActions["getPromptCacheKeepAliveSettings"]> =
		() => ({ enabled: false, maxRequestsPerSession: 3, maxCostUsdPerSession: 0.05, marginSeconds: 60 });
	private getLookAtSettingsFn: ExtensionContextActions["getLookAtSettings"] = () => ({
		enabled: true,
		models: undefined,
	});
	private getAskUserSettingsFn: () => { enabled: boolean; timeoutMinutes: number } = () => ({
		enabled: true,
		timeoutMinutes: 30,
	});
	private getBrowserEngineFn: NonNullable<ExtensionContextActions["getBrowserEngine"]> = () => undefined;
	private getSessionEnvFn: NonNullable<ExtensionContextActions["getSessionEnv"]> = () => undefined;
	private getSessionGrantsFn: NonNullable<ExtensionContextActions["getSessionGrants"]> = () => undefined;
	private getTelemetryPermittedFn: NonNullable<ExtensionContextActions["getTelemetryPermitted"]> = () => false;
	// A runner with no session (a hand's runtime) runs its tools on this machine, so its device files are local.
	private getDeviceFilesFn: NonNullable<ExtensionContextActions["getDeviceFiles"]> = localDeviceFiles;
	private getImageSettingsFn: ExtensionContextActions["getImageSettings"] = () => ({
		autoResize: true,
		blockImages: false,
	});
	private sessionSettingsFn: ExtensionContextActions["sessionSettings"] = createNoOpSessionSettings();
	private compactFn: (options?: CompactOptions) => void = () => {};
	private beginCompactionFn: ExtensionContextActions["beginCompaction"] = undefined;
	private updateCompactionFn: ExtensionContextActions["updateCompaction"] = undefined;
	private endCompactionFn: ExtensionContextActions["endCompaction"] = undefined;
	private getMessageRevisionFn: () => number = () => 0;
	private applyCompactionFn: ExtensionContextActions["applyCompaction"] = async () => ({
		applied: false,
		reason: "rejected",
	});
	private getSystemPromptFn: () => string = () => "";
	private getSystemPromptStablePrefixFn: () => string | undefined = () => undefined;
	private loopHookCallFn: (() => LoopHookCallFacts | undefined) | undefined;
	private getLoadedHookSourcesFn: ExtensionContextActions["getLoadedHookSources"] = () => ({
		agentDir: "",
		cwd: this.cwd,
		globalHookSourcePaths: [],
		globalHooksPath: "",
		preSessionHookSourcePaths: [],
		projectHookSourcePaths: [],
		projectHooksPath: "",
		runtimeHookSourcePaths: [],
	});
	private getSystemPromptOptionsFn: () => BuildSystemPromptOptions = () => ({ cwd: this.cwd });
	private readonly sessionlessBoundMembers = new Set<string>();
	private getPromptCachePrefixRequestFn: ExtensionContextActions["getPromptCachePrefixRequest"] = undefined;
	private onUserActivityFn: ExtensionContextActions["onUserActivity"];
	private getAgentDirFn: () => string = () => getAgentDir();
	private getInstructionScopeFn: (() => InstructionScope) | undefined;
	private executeToolFn: ExtensionContextActions["executeTool"];
	private sessionToolFor: ExtensionContextActions["executeSessionTool"];
	private offloadFn: ExtensionContextActions["offload"];
	private getCallableToolsFn: () => readonly AgentTool[] = () => [];
	private isModelIssuedToolCallFn: (toolCallId: string) => boolean = () => false;
	private promptSurfaceOfFn: (toolCallId: string) => PromptSurface | undefined = () => undefined;
	private inlineHtmlOfFn: (toolCallId: string) => boolean | undefined = () => this.rendersHtmlInline();
	private newSessionHandler: NewSessionHandler = async () => ({ cancelled: false });
	private forkHandler: ForkHandler = async () => ({ cancelled: false });
	private navigateTreeHandler: NavigateTreeHandler = async () => ({ cancelled: false });
	private editAssistantMessageHandler: EditAssistantMessageHandler = async () => ({ cancelled: false });
	private editUserMessageHandler: EditUserMessageHandler = async () => ({ cancelled: false });
	private switchSessionHandler: SwitchSessionHandler = async () => ({ cancelled: false });
	private reloadHandler: ReloadHandler | undefined;
	private reloadRequestPromise: Promise<void> | undefined;
	private shutdownHandler: ShutdownHandler = () => {};
	private readonly sessionStartTurns = new SessionStartTurnGate((error) =>
		this.emitError({
			extensionPath: RUNTIME_EXTENSION_PATH,
			event: "session_start",
			...extensionFailureFields(error),
		}),
	);
	private shortcutDiagnostics: ResourceDiagnostic[] = [];
	private commandDiagnostics: ResourceDiagnostic[] = [];
	private staleMessage: string | undefined;
	/** Set once `session_shutdown` dispatch began for this generation, by the host or by `invalidate()`. */
	private shutdownStarted = false;
	private retirementShutdown: Promise<void> = Promise.resolve();
	private toolHookLifecycleObserver: ExtensionToolHookLifecycleObserver | undefined;
	private nextToolHookRunIndex = 0;
	private uiPromptDepth = 0;
	private activeUIPrompt: { kind: UIPromptKind; title?: string; requestId: string; since: string } | undefined;
	private lifecycleAttentionObserver: (() => void) | undefined;

	constructor(
		extensions: Extension[],
		runtime: ExtensionRuntime,
		cwd: string,
		sessionManager: SessionManager | undefined,
		modelRegistry: ModelRegistry,
		eventBus: EventBus = createEventBus(),
	) {
		this.extensions = extensions;
		registerRunnerExtensions(this, extensions);
		this.runtime = runtime;
		runtime.mcpServers.bind(extensions);
		runtime.emitProviderLoginStart = (event) => this.emitProviderLoginStart(event);
		this.uiContext = noOpUIContext;
		this.cwd = cwd;
		this.sessionManager = sessionManager;
		this.modelRegistry = modelRegistry;
		this.eventBus = eventBus;
	}

	/**
	 * Hands over the tool-call work of the run that just ended; work started afterwards belongs to the next run, so a
	 * handler that outlives one run's settlement wait never holds a later run's (senpi#5470).
	 */
	takeRunToolCallWork(): ToolCallWork {
		const work = this.toolCallWork;
		this.toolCallWork = new ToolCallWork();
		return work;
	}

	/**
	 * Binds the runtime facts a runner without a session (a loopless runtime, S27a) can still answer: the registered
	 * tools (`pi.getAllTools()`), the active set (`pi.getActiveTools()` is empty and `pi.setActiveTools()` changes nothing:
	 * the active set belongs to a loop, as `getActiveTools()` answers) and, when given, where hook configuration is loaded from (its contexts then answer
	 * `getLoadedHookSources()` instead of refusing it). A session binds them through `bindCore`.
	 */
	bindSessionlessFacts(facts: {
		readonly getAllTools: GetAllToolsHandler;
		/** The runtime's own project trust decision: a runtime without a session never calls `bindCore` (senpi#8422). */
		readonly isProjectTrusted: () => boolean;
		/** The runtime's trust decision read fresh (`ctx.refreshProjectTrust`). */
		readonly refreshProjectTrust?: () => Promise<boolean>;
		/** Runs when an extension registers a tool after the runtime was built, so its registry takes the tool in. */
		readonly refreshTools?: RefreshToolsHandler;
		readonly getLoadedHookSources?: ExtensionContextActions["getLoadedHookSources"];
		/** The loop facts of the loop-hook call in progress on a hand (S33), if any. */
		readonly loopHookCall?: () => LoopHookCallFacts | undefined;
		/**
		 * Where `pi.sendMessage` goes from work a loop-hook call started, also after the call ended (a session would
		 * still deliver it): the call's sender, which carries it to the loop. None outside any call's work.
		 */
		readonly loopHookSend?: () => LoopHookCallFacts["sendMessage"] | undefined;
		/** Where `pi.appendEntry` and `pi.sendUserMessage` go from a loop-hook call's work, routed as `loopHookSend`. */
		readonly loopHookWrite?: () => Pick<LoopHookCallFacts, "appendEntry" | "sendUserMessage"> | undefined;
		/** The runtime's agent directory, whose settings budget its handlers (a session binds it through `bindCore`). */
		readonly getAgentDir?: () => string;
		/**
		 * A hand's route to the brain that owns its scope (H3): `pi.sendMessage`, `pi.sendUserMessage` and `pi.appendEntry`
		 * from work no loop-hook call started (a background command, a monitor, a detached eval cell, a subagent) go there,
		 * and `pi.isLoopRemote()` answers true. Without it they stay loop-side and unbound.
		 */
		readonly loopWake?: LoopWakeRoute;
		/** Backs `ExtensionToolContext.issuedByModel` on a runtime without a session (a hand's calls from the brain). */
		readonly isModelIssuedToolCall?: (toolCallId: string) => boolean;
		/** Backs `ExtensionToolContext.promptSurface` on a runtime without a session: the brain's, sent with the call. */
		readonly promptSurfaceOf?: (toolCallId: string) => PromptSurface | undefined;
		/** Backs `ExtensionToolContext.inlineHtml` on a runtime without a session: the brain's, sent with the call. */
		readonly inlineHtmlOf?: (toolCallId: string) => boolean | undefined;
	}): void {
		this.runtime.getAllTools = facts.getAllTools;
		if (facts.getAgentDir !== undefined) this.getAgentDirFn = facts.getAgentDir;
		this.isProjectTrustedFn = facts.isProjectTrusted;
		this.refreshProjectTrustFn = facts.refreshProjectTrust;
		if (facts.refreshTools !== undefined) this.runtime.refreshTools = facts.refreshTools;
		if (facts.isModelIssuedToolCall !== undefined) this.isModelIssuedToolCallFn = facts.isModelIssuedToolCall;
		if (facts.promptSurfaceOf !== undefined) this.promptSurfaceOfFn = facts.promptSurfaceOf;
		if (facts.inlineHtmlOf !== undefined) this.inlineHtmlOfFn = facts.inlineHtmlOf;
		this.loopHookCallFn = facts.loopHookCall;
		const send = facts.loopHookSend;
		const wake = facts.loopWake;
		if (send !== undefined || wake !== undefined)
			this.runtime.sendMessage = (message, options) => {
				const sendMessage = send?.() ?? wake?.sendMessage;
				if (sendMessage === undefined) throw loopSideUnbound("sendMessage");
				sendMessage(message, options);
			};
		const write = facts.loopHookWrite;
		if (write !== undefined || wake !== undefined) {
			// A loop-hook call's work writes through that call; any other work (or none bound) through the scope's wake route.
			this.runtime.appendEntry = (customType, data) => {
				const appendEntry = write?.()?.appendEntry ?? wake?.appendEntry;
				if (appendEntry === undefined) throw loopSideUnbound("appendEntry");
				appendEntry(customType, data);
			};
			this.runtime.sendUserMessage = (content, options) => {
				const sendUserMessage = write?.()?.sendUserMessage ?? wake?.sendUserMessage;
				if (sendUserMessage === undefined) throw loopSideUnbound("sendUserMessage");
				sendUserMessage(content, options);
			};
		}
		if (wake !== undefined) this.runtime.isLoopRemote = () => true;
		this.runtime.getActiveTools = () => this.getActiveTools();
		this.runtime.setActiveTools = () => {};
		if (facts.getLoadedHookSources === undefined) return;
		this.getLoadedHookSourcesFn = facts.getLoadedHookSources;
		this.sessionlessBoundMembers.add("getLoadedHookSources");
	}

	bindCore(
		actions: ExtensionActions,
		contextActions: ExtensionContextActions,
		providerActions?: {
			registerProvider?: (name: string, config: ProviderConfig, extensionPath?: string) => void;
			registerNativeProvider?: (provider: Provider, extensionPath?: string) => void;
			unregisterProvider?: (name: string) => void;
			registerVirtualModel?: (definition: VirtualModelDefinition) => void;
			unregisterVirtualModel?: (provider: string, id: string) => void;
		},
	): void {
		// Copy actions into the shared runtime (all extension APIs reference this)
		if (actions.lifecycle) this.runtime.lifecycle = actions.lifecycle;
		if (actions.secretScrub) this.runtime.secretScrub = actions.secretScrub;
		this.runtime.sendMessage = (message, options) => {
			if (options?.triggerTurn === true) this.sessionStartTurns.admit(() => actions.sendMessage(message, options));
			else actions.sendMessage(message, options);
		};
		// An itemized send answers its receipts from wherever its admission ends up running (senpi#3811).
		this.runtime.sendItemizedMessage = (message, options) => {
			const receipts = Promise.withResolvers<readonly SendMessageReceipt[] | undefined>();
			const send = () => {
				const itemized = actions.sendItemizedMessage;
				if (itemized === undefined) {
					actions.sendMessage(message, options);
					receipts.resolve(undefined);
				} else itemized(message, options).then(receipts.resolve, receipts.reject);
			};
			if (options.triggerTurn === true) this.sessionStartTurns.admit(send);
			else send();
			return receipts.promise;
		};
		this.runtime.sendUserMessage = (content, options) => {
			// Captured at admission: a deferred answer keeps the origin it was delivered with.
			const inputOrigin: InputOrigin = this.personAnswerPending ? "person" : "extension";
			this.personAnswerPending = false;
			this.sessionStartTurns.admit(() => actions.sendUserMessage(content, options, inputOrigin));
		};
		this.runtime.appendEntry = actions.appendEntry;
		this.runtime.setSessionName = actions.setSessionName;
		this.runtime.getSessionName = actions.getSessionName;
		this.runtime.setLabel = actions.setLabel;
		this.runtime.executeTool = actions.executeTool;
		this.runtime.getActiveTools = actions.getActiveTools;
		this.runtime.getAllTools = actions.getAllTools;
		this.runtime.getSettings = actions.getSettings;
		this.runtime.setActiveTools = actions.setActiveTools;
		this.runtime.refreshTools = actions.refreshTools;
		this.runtime.registerRemovedToolHint = actions.registerRemovedToolHint;
		this.runtime.registerLazyToolActivator = actions.registerLazyToolActivator;
		this.runtime.getCommands = actions.getCommands;
		this.runtime.setModel = actions.setModel;
		this.runtime.getThinkingLevel = actions.getThinkingLevel;
		this.runtime.setThinkingLevel = actions.setThinkingLevel;
		this.runtime.setSessionModel = actions.setSessionModel;
		this.runtime.setSessionThinkingLevel = actions.setSessionThinkingLevel;
		this.runtime.setSessionFastMode = actions.setSessionFastMode;
		if (actions.sessionControl) this.runtime.sessionControl = actions.sessionControl;
		if (actions.armToolBarrier) this.runtime.armToolBarrier = actions.armToolBarrier;
		if (actions.releaseToolBarrier) this.runtime.releaseToolBarrier = actions.releaseToolBarrier;
		this.runtime.createContext = () => this.createContext();

		this.offloadFn = contextActions.offload;
		// Context actions (required)
		this.getModel = contextActions.getModel;
		this.getServiceTier = contextActions.getServiceTier;
		this.getEffectiveServiceTier = contextActions.getEffectiveServiceTier ?? contextActions.getServiceTier;
		this.getScopedModels = contextActions.getScopedModels;
		this.isIdleFn = contextActions.isIdle;
		this.engineTurnsHeldFn = contextActions.engineTurnsHeld ?? (() => false);
		this.noteHeldWakeFn = contextActions.noteHeldWake ?? (() => {});
		this.pauseActions = {
			getPauseState: contextActions.getPauseState,
			fenceRun: contextActions.fenceRun,
			releaseRunFence: contextActions.releaseRunFence,
		};
		this.registerRunBackgroundJobFn = contextActions.registerRunBackgroundJob;
		this.questionInput = contextActions.questionInput;
		this.isProjectTrustedFn = contextActions.isProjectTrusted;
		this.refreshProjectTrustFn = contextActions.refreshProjectTrust;
		this.getSignalFn = contextActions.getSignal;
		this.abortFn = contextActions.abort;
		this.hasPendingMessagesFn = contextActions.hasPendingMessages;
		this.hasQueuedPersonInputFn = contextActions.hasQueuedPersonInput ?? (() => false);
		this.isCompactingFn = contextActions.isCompacting;
		this.checkReloadVetoFn = contextActions.checkReloadVeto;
		this.shutdownHandler = contextActions.shutdown;
		this.getContextUsageFn = contextActions.getContextUsage;
		this.getCompactionSettingsFn = contextActions.getCompactionSettings;
		this.getCompactionModelFn = contextActions.getCompactionModel;
		if (contextActions.getPromptCacheSafeWaitSeconds)
			this.getPromptCacheSafeWaitSecondsFn = contextActions.getPromptCacheSafeWaitSeconds;
		if (contextActions.getPromptCacheGoalBackstopMaxSeconds)
			this.getPromptCacheGoalBackstopMaxSecondsFn = contextActions.getPromptCacheGoalBackstopMaxSeconds;
		if (contextActions.getPromptCacheKeepAliveSettings)
			this.getPromptCacheKeepAliveSettingsFn = contextActions.getPromptCacheKeepAliveSettings;
		this.getLookAtSettingsFn = contextActions.getLookAtSettings;
		if (contextActions.getAskUserSettings) this.getAskUserSettingsFn = contextActions.getAskUserSettings;
		if (contextActions.getBrowserEngine) this.getBrowserEngineFn = contextActions.getBrowserEngine;
		if (contextActions.getSessionEnv) this.getSessionEnvFn = contextActions.getSessionEnv;
		if (contextActions.getSessionGrants) this.getSessionGrantsFn = contextActions.getSessionGrants;
		if (contextActions.getTelemetryPermitted) this.getTelemetryPermittedFn = contextActions.getTelemetryPermitted;
		if (contextActions.getDeviceFiles) this.getDeviceFilesFn = contextActions.getDeviceFiles;
		this.getImageSettingsFn = contextActions.getImageSettings;
		this.sessionSettingsFn = contextActions.sessionSettings;
		this.compactFn = contextActions.compact;
		this.beginCompactionFn = contextActions.beginCompaction;
		this.updateCompactionFn = contextActions.updateCompaction;
		this.endCompactionFn = contextActions.endCompaction;
		this.getMessageRevisionFn = contextActions.getMessageRevision;
		this.applyCompactionFn = contextActions.applyCompaction;
		this.getSystemPromptFn = contextActions.getSystemPrompt;
		this.getSystemPromptStablePrefixFn = contextActions.getSystemPromptStablePrefix ?? (() => undefined);
		this.getLoadedHookSourcesFn = contextActions.getLoadedHookSources;
		if (contextActions.getAgentDir) this.getAgentDirFn = contextActions.getAgentDir;
		this.getInstructionScopeFn = contextActions.getInstructionScope;
		this.getSystemPromptOptionsFn = contextActions.getSystemPromptOptions ?? (() => ({ cwd: this.cwd }));
		this.getPromptCachePrefixRequestFn = contextActions.getPromptCachePrefixRequest;
		this.onUserActivityFn = contextActions.onUserActivity;
		this.executeToolFn = contextActions.executeTool;
		this.sessionToolFor = contextActions.executeSessionTool;
		this.getCallableToolsFn = contextActions.getCallableTools ?? (() => []);
		this.isModelIssuedToolCallFn = contextActions.isModelIssuedToolCall ?? (() => false);
		this.promptSurfaceOfFn = () => this.getSystemPromptOptionsFn().surface;
		// Servers registered from now on reach the extension that connects them right away. Servers
		// registered during loading are read on session_start.
		this.runtime.mcpServers.setChangeListener(() => {
			void this.emit({ type: "mcp_servers_change", servers: this.runtime.mcpServers.list() });
		});

		for (const extension of this.extensions) {
			for (const [name, hint] of extension.removedToolHints ?? []) {
				actions.registerRemovedToolHint(name, hint);
			}
			for (const activator of extension.lazyToolActivators ?? []) {
				actions.registerLazyToolActivator(activator);
			}
		}

		// Flush provider registrations queued during extension loading, replaying the
		// original call order so last-registration-wins holds across mixed
		// legacy (name/config) and native registrations.
		for (const registration of drainPendingProviderRegistrations(this.runtime)) {
			try {
				if (registration.kind === "config") {
					if (providerActions?.registerProvider) {
						providerActions.registerProvider(registration.name, registration.config, registration.extensionPath);
					} else {
						this.modelRegistry.registerProvider(registration.name, registration.config);
					}
				} else if (providerActions?.registerNativeProvider) {
					providerActions.registerNativeProvider(registration.provider, registration.extensionPath);
				} else {
					this.modelRegistry.registerProvider(registration.provider);
				}
			} catch (err) {
				this.emitError({
					extensionPath: registration.extensionPath,
					event: "register_provider",
					...extensionFailureFields(err),
				});
			}
		}
		const registerVirtualModel = (definition: VirtualModelDefinition) => {
			if (providerActions?.registerVirtualModel) providerActions.registerVirtualModel(definition);
			else this.modelRegistry.registerVirtualModel(definition);
		};
		for (const { definition, extensionPath } of this.runtime.pendingVirtualModelRegistrations) {
			try {
				registerVirtualModel(definition);
			} catch (err) {
				this.emitError({
					extensionPath,
					event: "register_virtual_model",
					...extensionFailureFields(err),
				});
			}
		}
		this.runtime.pendingVirtualModelRegistrations = [];

		// From this point on, provider registration/unregistration takes effect immediately
		// without requiring a /reload.
		this.runtime.registerProvider = (name, config, extensionPath) => {
			if (providerActions?.registerProvider) {
				providerActions.registerProvider(name, config, extensionPath);
				return;
			}
			this.modelRegistry.registerProvider(name, config);
		};
		this.runtime.registerNativeProvider = (provider, extensionPath) => {
			if (providerActions?.registerNativeProvider) {
				providerActions.registerNativeProvider(provider, extensionPath);
				return;
			}
			this.modelRegistry.registerProvider(provider);
		};
		this.runtime.unregisterProvider = (name) => {
			if (providerActions?.unregisterProvider) {
				providerActions.unregisterProvider(name);
				return;
			}
			this.modelRegistry.unregisterProvider(name);
		};
		this.runtime.registerVirtualModel = registerVirtualModel;
		this.runtime.unregisterVirtualModel = (provider, id) => {
			if (providerActions?.unregisterVirtualModel) providerActions.unregisterVirtualModel(provider, id);
			else this.modelRegistry.unregisterVirtualModel(provider, id);
		};
	}

	bindCommandContext(actions?: ExtensionCommandContextActions): void {
		if (actions) {
			this.waitForIdleFn = actions.waitForIdle;
			this.newSessionHandler = actions.newSession;
			this.forkHandler = actions.fork;
			this.navigateTreeHandler = actions.navigateTree;
			this.editAssistantMessageHandler = actions.editAssistantMessage;
			this.editUserMessageHandler = actions.editUserMessage;
			this.switchSessionHandler = actions.switchSession;
			this.reloadHandler = actions.reload;
			return;
		}

		this.waitForIdleFn = async () => {};
		this.newSessionHandler = async () => ({ cancelled: false });
		this.forkHandler = async () => ({ cancelled: false });
		this.navigateTreeHandler = async () => ({ cancelled: false });
		this.editAssistantMessageHandler = async () => ({ cancelled: false });
		this.editUserMessageHandler = async () => ({ cancelled: false });
		this.switchSessionHandler = async () => ({ cancelled: false });
		this.reloadHandler = undefined;
	}

	private requestReload(): Promise<void> {
		if (!this.reloadHandler) return Promise.resolve();
		if (!this.reloadRequestPromise) {
			this.reloadRequestPromise = this.reloadHandler().finally(() => {
				this.reloadRequestPromise = undefined;
			});
		}
		return this.reloadRequestPromise;
	}

	setUIContext(uiContext?: ExtensionUIContext, mode: ExtensionMode = "print"): void {
		this.uiContext = uiContext ? this.wrapUIPromptContext(uiContext) : noOpUIContext;
		this.mode = mode;
	}

	/**
	 * Route this runner's UI through a runtime's UI broker (senpi#5228): its attached presenter answers, and with
	 * none attached the UI is unbound. A session binds its UI with `setUIContext` and never sets a broker.
	 */
	setUiBroker(broker: RuntimeUiBroker | undefined): void {
		this.uiBroker = broker;
	}

	/** Whether the UI this runner talks to shows a `show_html_page` result inline (`inline_html`, senpi#6346). */
	rendersHtmlInline(): boolean {
		return this.currentUIContext().capabilities?.inlineHtml === true;
	}

	private currentUIContext(): ExtensionUIContext {
		if (this.uiBroker === undefined) return this.uiContext;
		const presenter = this.uiBroker.presenter;
		if (presenter === undefined) return noOpUIContext;
		let wrapped = this.brokerUIContexts.get(presenter);
		if (wrapped === undefined) {
			wrapped = this.wrapUIPromptContext(presenter);
			this.brokerUIContexts.set(presenter, wrapped);
		}
		return wrapped;
	}

	setToolHookLifecycleObserver(observer?: ExtensionToolHookLifecycleObserver): void {
		this.toolHookLifecycleObserver = observer;
	}

	setLifecycleAttentionObserver(observer: () => void): void {
		this.lifecycleAttentionObserver = observer;
	}

	getLifecycleHumanWait(): Omit<import("../session-lifecycle-types.ts").HumanWait, "originSessionId"> | undefined {
		const prompt = this.activeUIPrompt;
		if (this.mode === "rpc" || !prompt) return undefined;
		return {
			kind: prompt.kind === "confirm" ? "approval" : "question",
			requestId: prompt.requestId,
			revision: 1,
			since: prompt.since,
		};
	}

	private wrapUIPromptContext(ui: ExtensionUIContext): ExtensionUIContext {
		const questionFn = ui.question;
		return inheritMcpMrtrPresentation(ui, {
			...ui,
			// Read through, not copied: an RPC UI's capabilities change while the session runs (set_client_info `inline_html`,
			// senpi#7572 `answerer`).
			get capabilities() {
				return ui.capabilities;
			},
			select: (title, options, opts) => this.withUIPrompt("select", title, () => ui.select(title, options, opts)),
			confirm: (title, message, opts) => this.withUIPrompt("confirm", title, () => ui.confirm(title, message, opts)),
			input: (title, placeholder, opts) =>
				this.withUIPrompt("input", opts?.secret ? undefined : title, () => ui.input(title, placeholder, opts)),
			editor: (title, prefill, opts) => this.withUIPrompt("editor", title, () => ui.editor(title, prefill, opts)),
			custom: (factory, options) => this.withUIPrompt("custom", undefined, () => ui.custom(factory, options)),
			...(questionFn
				? {
						question: (request, opts) =>
							this.withUIPrompt(
								"question",
								request.questions[0]?.header,
								() => questionFn(request, opts),
								request.requestId,
							),
					}
				: {}),
		});
	}

	private withUIPrompt<T>(
		kind: UIPromptKind,
		title: string | undefined,
		run: () => Promise<T>,
		requestId: string = crypto.randomUUID(),
	): Promise<T> {
		const outerPrompt = this.uiPromptDepth++ === 0;
		if (outerPrompt) {
			this.activeUIPrompt = { kind, title, requestId, since: new Date().toISOString() };
			this.lifecycleAttentionObserver?.();
			this.emitUIPromptEvent({ type: "ui_prompt_start", reason: "ui_prompt", kind, ...(title ? { title } : {}) });
		}
		const finish = () => {
			if (--this.uiPromptDepth > 0) return;
			this.uiPromptDepth = 0;
			const prompt = this.activeUIPrompt ?? { kind, title };
			this.activeUIPrompt = undefined;
			this.lifecycleAttentionObserver?.();
			this.emitUIPromptEvent({
				type: "ui_prompt_end",
				reason: "ui_prompt",
				kind: prompt.kind,
				...(prompt.title ? { title: prompt.title } : {}),
			});
		};
		try {
			return run().finally(finish);
		} catch (err) {
			finish();
			throw err;
		}
	}

	private emitUIPromptEvent(event: Extract<RunnerEmitEvent, { type: "ui_prompt_start" | "ui_prompt_end" }>): void {
		queueMicrotask(() => {
			void this.emit(event);
		});
	}

	getUIContext(): ExtensionUIContext {
		return this.currentUIContext();
	}

	/** True while session_start handlers run and the turns they trigger are still held. */
	sessionStartTurnsHeld(): boolean {
		return this.sessionStartTurns.holding;
	}

	hasUI(): boolean {
		return this.currentUIContext() !== noOpUIContext && !isPresentationOnly(this.uiBroker?.presenter);
	}

	/** Whether the extension loaded at `path` has that undeclared handler for `event` (a forwarded event's target, S29). */
	servesForwardedHandler(path: string, event: "tool_call" | "tool_result", handler: number): boolean {
		return servesForwardedHandler(this.extensions, path, event, handler);
	}

	/** The extensions whose undeclared registrations span loop events and tool events (S29). */
	twoSidedExtensionPaths(): Set<string> {
		return twoSidedExtensions(this.extensions);
	}

	getExtensionPaths(): string[] {
		return this.extensions.map((e) => e.path);
	}

	getExtensionIdentities(): Array<{ path: string; resolvedPath: string }> {
		return this.extensions.map(({ path, resolvedPath }) => ({ path, resolvedPath }));
	}

	readonly #reportedChildModuleReplacements = new Set<string>();

	/**
	 * Every registered child module by id. Unlike tools, the last extension to register an id wins, in load order; the
	 * replacement is logged once, so a module that shadows another (a builtin's included) is never silent.
	 */
	getAllChildModules(): Map<string, RegisteredChildModule> {
		const modules = new Map<string, RegisteredChildModule>();
		for (const ext of this.extensions)
			for (const [id, entry] of ext.childModules ?? []) {
				const earlier = modules.get(id);
				const replacement = `${id}\0${earlier?.sourceInfo.path}\0${entry.sourceInfo.path}`;
				if (
					earlier !== undefined &&
					earlier.sourceInfo.path !== entry.sourceInfo.path &&
					!this.#reportedChildModuleReplacements.has(replacement)
				) {
					this.#reportedChildModuleReplacements.add(replacement);
					console.warn(
						`Child module "${id}" from ${entry.sourceInfo.path} replaces the one from ${earlier.sourceInfo.path}`,
					);
				}
				modules.set(id, entry);
			}
		return modules;
	}

	/**
	 * Get all registered tools from all extensions. The first registration within a source tier
	 * wins, while a non-builtin extension may override a builtin extension tool.
	 */
	getAllRegisteredTools(): RegisteredTool[] {
		const toolsByName = new Map<string, RegisteredTool>();
		for (const ext of this.extensions) {
			for (const tool of ext.tools.values()) {
				const existing = toolsByName.get(tool.definition.name);
				if (!existing || (existing.sourceInfo.source === "builtin" && tool.sourceInfo.source !== "builtin")) {
					toolsByName.set(tool.definition.name, tool);
				}
			}
		}
		return Array.from(toolsByName.values());
	}

	/** Metadata-only denied roots declared by registered filesystem policies. */
	getFilesystemPolicyDeniedRoots(): readonly string[] {
		return this.extensions.flatMap((extension) =>
			(extension.filesystemPolicies ?? []).flatMap((policy) => policy.deniedRoots ?? []),
		);
	}

	/** Subscribes an RPC client to extension events, then tells extensions a client just subscribed. */
	onRpcEvent(handler: (event: ExtensionRpcEvent) => void): () => void {
		const off = this.eventBus.on(EXTENSION_RPC_EVENT_CHANNEL, (data) => {
			handler(data as ExtensionRpcEvent);
		});
		this.replayRpcState(handler);
		return off;
	}

	/**
	 * Asks extensions to send their current state to one receiver only, the way a new subscription gets it: a client
	 * that joins a session whose subscription already exists (a second attachment on a shared host) gets it this way.
	 */
	replayRpcState(receiver: (event: ExtensionRpcEvent) => void): void {
		// The replay belongs to this one call; a bus listener must not keep a live client callback.
		let replay: typeof receiver | undefined = receiver;
		try {
			this.eventBus.emit(EXTENSION_RPC_SUBSCRIBED_CHANNEL, (event: ExtensionRpcEvent) => replay?.(event));
		} finally {
			replay = undefined;
		}
	}

	/**
	 * Subscribe to a raw bus channel. Used by the session to observe activity
	 * signals extensions publish about work that outlives a turn (`wake_source_state`).
	 */
	onBusEvent(channel: string, handler: (data: unknown) => void): () => void {
		return this.eventBus.on(channel, handler);
	}

	/** Publish a session-originated signal on the shared bus, for extensions and hosts that observe it. */
	emitBusEvent(channel: string, data: unknown): void {
		this.eventBus.emit(channel, data);
	}

	/** Get extension-declared MCP servers (first declaration per name wins). */
	getRegisteredMcpServers(): readonly RegisteredMcpServerDeclaration[] {
		return this.runtime.mcpServers.declarations();
	}

	/** Whether a loaded extension handles `mcp_servers_change`, which makes it the one connecting registered servers. */
	extensionConnectsMcpServers(): boolean {
		return this.hasHandlers("mcp_servers_change");
	}

	/** Get a tool definition by name. Returns undefined if not found. */
	getToolDefinition(toolName: string): RegisteredTool["definition"] | undefined {
		for (const ext of this.extensions) {
			const tool = ext.tools.get(toolName);
			if (tool) {
				return tool.definition;
			}
		}
		return undefined;
	}

	getFlags(): Map<string, ExtensionFlag> {
		const allFlags = new Map<string, ExtensionFlag>();
		for (const ext of this.extensions) {
			for (const [name, flag] of ext.flags) {
				if (!allFlags.has(name)) {
					allFlags.set(name, flag);
				}
			}
		}
		return allFlags;
	}

	setFlagValue(name: string, value: boolean | string): void {
		this.runtime.flagValues.set(name, value);
	}

	getFlagValues(): Map<string, boolean | string> {
		return new Map(this.runtime.flagValues);
	}

	getShortcuts(resolvedKeybindings: KeybindingsConfig): Map<KeyId, ExtensionShortcut> {
		this.shortcutDiagnostics = [];
		const builtinKeybindings = buildBuiltinKeybindings(resolvedKeybindings);
		const extensionShortcuts = new Map<KeyId, ExtensionShortcut>();

		const addDiagnostic = (message: string, extensionPath: string) => {
			this.shortcutDiagnostics.push({ type: "warning", message, path: extensionPath });
			if (!this.hasUI()) {
				console.warn(message);
			}
		};

		for (const ext of this.extensions) {
			for (const [key, shortcut] of ext.shortcuts) {
				const normalizedKey = key.toLowerCase() as KeyId;

				const builtInKeybinding = builtinKeybindings[normalizedKey];
				if (builtInKeybinding?.restrictOverride === true) {
					addDiagnostic(
						`Extension shortcut '${key}' from ${shortcut.extensionPath} conflicts with built-in shortcut. Skipping.`,
						shortcut.extensionPath,
					);
					continue;
				}

				if (builtInKeybinding?.restrictOverride === false) {
					addDiagnostic(
						`Extension shortcut conflict: '${key}' is built-in shortcut for ${builtInKeybinding.keybinding} and ${shortcut.extensionPath}. Using ${shortcut.extensionPath}.`,
						shortcut.extensionPath,
					);
				}

				const existingExtensionShortcut = extensionShortcuts.get(normalizedKey);
				if (existingExtensionShortcut) {
					addDiagnostic(
						`Extension shortcut conflict: '${key}' registered by both ${existingExtensionShortcut.extensionPath} and ${shortcut.extensionPath}. Using ${shortcut.extensionPath}.`,
						shortcut.extensionPath,
					);
				}
				extensionShortcuts.set(normalizedKey, shortcut);
			}
		}
		return extensionShortcuts;
	}

	getShortcutDiagnostics(): ResourceDiagnostic[] {
		return this.shortcutDiagnostics;
	}

	invalidate(
		message = "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		shutdown: SessionShutdownEvent = { type: "session_shutdown", reason: "quit" },
	): void {
		if (this.staleMessage) return;
		// A generation never retires without its session_shutdown (senpi#7785): a bare dispose() skipped every
		// extension's teardown and left its timers armed against this generation's ctx.
		if (!this.shutdownStarted) this.startShutdownOnRetirement(shutdown);
		this.staleMessage = message;
		this.runtime.invalidate(message);
	}

	/** Settles once the `session_shutdown` handlers `invalidate()` started (if any) have settled or run out of budget. */
	whenRetired(): Promise<void> {
		return this.retirementShutdown;
	}

	private startShutdownOnRetirement(event: SessionShutdownEvent): void {
		this.shutdownStarted = true;
		const handlers = flattenHandlers(this.extensions, "session_shutdown");
		if (handlers.length === 0) {
			reclaimRunnerHandles(this);
			return;
		}
		this.retirementShutdown = startShutdownHandlersOnRetirement(
			handlers.map(({ path, handler }) => ({
				extensionPath: path,
				call: (signal: AbortSignal) => handler({ ...event, signal }, this.createContext(path)),
			})),
			this.resolveSessionShutdownBudget().handler,
			(extensionPath, error) =>
				this.emitError({
					extensionPath,
					event: "session_shutdown",
					...extensionFailureFields(error),
				}),
		).then(() => reclaimRunnerHandles(this));
	}

	get isActive(): boolean {
		return this.staleMessage === undefined;
	}

	/**
	 * Deferred `ctx.afterSessionStart` work runs only while this generation still owns its session: a switch,
	 * new session, reload or dispose during the `session_start` dispatch retires it, and its ctx would throw
	 * `StaleExtensionContextError` on first use. A returned promise is observed here so its rejection is
	 * reported, never unhandled; a stale error raised by a retirement mid-publish is dropped the same way.
	 */
	private runAfterSessionStart(publish: () => void | Promise<void>): void {
		if (this.staleMessage) return;
		const report = (error: unknown) => {
			if (error instanceof StaleExtensionContextError) return;
			this.emitError({
				extensionPath: RUNTIME_EXTENSION_PATH,
				event: "session_start",
				...extensionFailureFields(error),
			});
		};
		try {
			void Promise.resolve(publish()).catch(report);
		} catch (error) {
			report(error);
		}
	}

	private assertActive(): void {
		if (this.staleMessage) {
			throw new StaleExtensionContextError(this.staleMessage);
		}
	}

	onError(listener: ExtensionErrorListener): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	/**
	 * The host's budget for handlers of the queued lifecycle and boundary events, who hears their stalls, and the turn
	 * that owns a wait started now (the turn deadline releases only its own turn's waits).
	 */
	setEventHandlerBudget(
		budget: () => ExtensionHandlerBudget,
		onStall: (stall: ExtensionHandlerStall) => void,
		turnScope: () => number = () => 0,
	): void {
		this.eventHandlerBudget = budget;
		this.handlerStallListener = onStall;
		this.handlerTurnScope = turnScope;
	}

	/** Stops waiting on the given turn's handlers that are still running (the turn deadline's release). */
	releaseHeldHandlers(turn: number, verdict: HandlerStopVerdict = "released"): number {
		return this.heldHandlerWaits.release(turn, verdict);
	}

	/**
	 * Resolved once per emission, before any handler starts. An invalid setting must never leave handlers unawaited,
	 * so it is reported once and the shipped defaults apply, as for `session_shutdown`.
	 */
	private resolveEventHandlerBudget(): ExtensionHandlerBudget {
		try {
			return this.eventHandlerBudget();
		} catch (err) {
			if (!this.reportedInvalidHandlerBudget) {
				this.reportedInvalidHandlerBudget = true;
				console.warn(
					`Using the default extension event handler budget (warn ${DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS}ms, hard cap ${DEFAULT_EXTENSION_EVENT_HANDLER_TIMEOUT_MS}ms): ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return {
				warnMs: DEFAULT_EXTENSION_EVENT_HANDLER_WARN_MS,
				timeoutMs: DEFAULT_EXTENSION_EVENT_HANDLER_TIMEOUT_MS,
			};
		}
	}

	private walkHandlers<R>(sequence: BudgetedSequence<R>): Promise<R> {
		return runBudgetedSequence(sequence, {
			budget: this.resolveEventHandlerBudget(),
			held: { waits: this.heldHandlerWaits, scope: this.handlerTurnScope },
			onStall: (stall) => this.handlerStallListener?.(stall),
		});
	}

	private reportStoppedHandler(
		extensionPath: string,
		event: string,
		verdict: HandlerStopVerdict,
		budget: ExtensionHandlerBudget,
	): void {
		// A person moving on from a settled run is not a failure: session.log records it (stage "released"), nothing else.
		if (verdict === "yielded") return;
		const error =
			verdict === "timed_out"
				? `handler timed out after ${budget.timeoutMs}ms`
				: "handler released when the turn was stopped";
		this.emitError({ extensionPath, event, error });
	}

	private reportHandlerFailure(extensionPath: string, event: string, err: unknown): void {
		this.emitError({
			extensionPath,
			event,
			...extensionFailureFields(err),
		});
	}

	/**
	 * One loop-side event a hosted loop forwarded to this hand (senpi#5898): only the extensions `only` accepts run it,
	 * serially under the host's event handler budget, with failures reported as in a session. `session_shutdown` takes a
	 * session's own shutdown path instead (its per-handler cap and `event.signal`). A `session_before_*` event returns its
	 * result as a session's emit does: the last handler result, and the first `cancel` ends the walk.
	 */
	emitForwardedLoopEvent<TEvent extends RunnerEmitEvent>(
		event: TEvent,
		only: (extensionPath: string) => boolean,
	): Promise<RunnerEmitResult<TEvent>> {
		if (event.type === "session_shutdown") return this.dispatchEmit(event, only);
		return this.dispatchLifecycle(event, only) as Promise<RunnerEmitResult<TEvent>>;
	}

	/**
	 * Agent lifecycle events: every handler runs, serially, under the host budget (senpi#3650). Only a forwarded
	 * `session_before_*` event has a result (see `emitForwardedLoopEvent`).
	 */
	private dispatchLifecycle(
		event: RunnerEmitEvent,
		only?: (extensionPath: string) => boolean,
	): Promise<SessionBeforeEventResult | undefined> {
		const all = flattenHandlers(this.extensions, event.type);
		const entries = only === undefined ? all : all.filter((entry) => only(entry.path));
		let result: SessionBeforeEventResult | undefined;
		return this.walkHandlers<SessionBeforeEventResult | undefined>({
			event: event.type,
			length: entries.length,
			extensionPath: (index) => entryAt(entries, index).path,
			start: (index) => {
				const { path, handler } = entryAt(entries, index);
				const work = handler(event, this.createContext(path));
				return isToolCallEvent(event.type) ? this.toolCallWork.track(work) : work;
			},
			settle: (index, outcome) => {
				if (!outcome.ok) this.reportHandlerFailure(entryAt(entries, index).path, event.type, outcome.error);
				else if (this.isSessionBeforeEvent(event) && outcome.value)
					result = outcome.value as SessionBeforeEventResult;
			},
			skip: (index, verdict, budget) =>
				this.reportStoppedHandler(entryAt(entries, index).path, event.type, verdict, budget),
			halted: () => result?.cancel === true,
			finish: () => result,
		});
	}

	emitError(error: ExtensionError): void {
		recordExtensionFailure(error);
		for (const listener of this.errorListeners) {
			listener(error);
		}
	}

	hasHandlers(eventType: string): boolean {
		for (const ext of this.extensions) {
			const handlers = ext.handlers.get(eventType);
			if (handlers && handlers.length > 0) {
				return true;
			}
		}
		return false;
	}

	/** Paths of the extensions that registered at least one handler for `eventType`, in load order. */
	getHandlerExtensionPaths(eventType: string): string[] {
		return this.extensions.filter((ext) => (ext.handlers.get(eventType)?.length ?? 0) > 0).map((ext) => ext.path);
	}

	private getToolHookStatusMessage(extensionPath: string, hookName: ExtensionToolHookName): string {
		const builtinMatch = /^<builtin:([^>]+)>$/.exec(extensionPath);
		const builtinName = builtinMatch?.[1];
		if (builtinName === "permission-system") {
			return "matching project rules";
		}
		if (builtinName === "bash-timeout") {
			return "applying bash timeout";
		}
		if (builtinName === "compaction") {
			return hookName === "PreToolUse" ? "checking compaction state" : "checking tool result size";
		}
		if (builtinName === "tool-pair-guard") {
			return "checking tool/result pairs";
		}

		const extensionName =
			builtinName ??
			(extensionPath.startsWith("<") && extensionPath.endsWith(">")
				? extensionPath.slice(1, -1)
				: basename(extensionPath).replace(/\.(?:c|m)?[jt]sx?$/, ""));
		return boundedToolHookStatusMessage(`running ${extensionName}`);
	}

	private emitToolHookLifecycleEvent(event: ExtensionToolHookLifecycleEvent): void {
		this.toolHookLifecycleObserver?.(event);
	}

	private beginToolHookRun(
		baseContext: ExtensionContext,
		run: {
			hookName: ExtensionToolHookName;
			toolName: string;
			toolCallId: string;
			extensionPath: string;
		},
	): {
		readonly context: ExtensionContext;
		end(status: ExtensionToolHookLifecycleStatus, errorMessage?: string): void;
	} {
		const base = {
			type: "tool_hook_status" as const,
			hookRunId: `${run.toolCallId}:${run.hookName}:${this.nextToolHookRunIndex++}`,
			hookName: run.hookName,
			toolName: run.toolName,
			toolCallId: run.toolCallId,
			extensionPath: run.extensionPath,
			startedAt: Date.now(),
		};
		let statusMessage = this.getToolHookStatusMessage(run.extensionPath, run.hookName);
		let ended = false;
		this.emitToolHookLifecycleEvent({ ...base, phase: "start", statusMessage });
		// Property descriptors keep the guarded getters from createContext() lazy; a
		// spread would freeze their current values and bypass stale-instance checks.
		const context = Object.defineProperties({}, Object.getOwnPropertyDescriptors(baseContext)) as ExtensionContext;
		context.updateToolHookStatus = (update: string) => {
			if (ended) return;
			statusMessage = sanitizedToolHookStatusMessage(update);
			this.emitToolHookLifecycleEvent({ ...base, phase: "update", statusMessage });
		};
		return {
			context,
			end: (status, errorMessage) => {
				if (ended) return;
				ended = true;
				this.emitToolHookLifecycleEvent({
					...base,
					phase: "end",
					statusMessage,
					completedAt: Date.now(),
					status,
					...(errorMessage !== undefined ? { errorMessage } : {}),
				});
			},
		};
	}

	getMessageRenderer(customType: string): MessageRenderer | undefined {
		for (const ext of this.extensions) {
			const renderer = ext.messageRenderers.get(customType);
			if (renderer) {
				return renderer;
			}
		}
		return undefined;
	}

	/** Every loaded extension's memory reporters, in load order; the report keeps the first of a name. */
	getMemoryReporters(): NamedMemoryReporter[] {
		return this.extensions.flatMap((ext) =>
			[...(ext.memoryReporters ?? new Map())].map(([name, reporter]) => ({ name, reporter })),
		);
	}

	getMarkdownTransformers(): MarkdownTransformer[] {
		return this.extensions.flatMap((ext) => (ext.markdownTransformer ? [ext.markdownTransformer] : []));
	}

	getEntryRenderer(customType: string): EntryRenderer | undefined {
		for (const ext of this.extensions) {
			const renderer = ext.entryRenderers?.get(customType);
			if (renderer) {
				return renderer;
			}
		}
		return undefined;
	}

	/** Options registered alongside the renderer `getEntryRenderer` returns for this custom type. */
	getEntryRendererOptions(customType: string): EntryRendererOptions | undefined {
		const owner = this.extensions.find((ext) => ext.entryRenderers?.has(customType));
		return owner?.entryRendererOptions?.get(customType);
	}

	private resolveRegisteredCommands(): ResolvedCommand[] {
		const commands: RegisteredCommand[] = [];
		const counts = new Map<string, number>();

		for (const ext of this.extensions) {
			for (const command of ext.commands.values()) {
				commands.push(command);
				counts.set(command.name, (counts.get(command.name) ?? 0) + 1);
			}
		}

		const seen = new Map<string, number>();
		const takenInvocationNames = new Set<string>();

		return commands.map((command) => {
			const occurrence = (seen.get(command.name) ?? 0) + 1;
			seen.set(command.name, occurrence);

			let invocationName = (counts.get(command.name) ?? 0) > 1 ? `${command.name}:${occurrence}` : command.name;

			if (takenInvocationNames.has(invocationName)) {
				let suffix = occurrence;
				do {
					suffix++;
					invocationName = `${command.name}:${suffix}`;
				} while (takenInvocationNames.has(invocationName));
			}

			takenInvocationNames.add(invocationName);
			return {
				...command,
				invocationName,
			};
		});
	}

	getModelRegistry(): ModelRegistry {
		return this.modelRegistry;
	}

	getRegisteredCommands(): ResolvedCommand[] {
		this.commandDiagnostics = [];
		return this.resolveRegisteredCommands();
	}

	getCommandDiagnostics(): ResourceDiagnostic[] {
		return this.commandDiagnostics;
	}

	getCommand(name: string): ResolvedCommand | undefined {
		return this.resolveRegisteredCommands().find((command) => command.invocationName === name);
	}

	async requestRpc(name: string, data: unknown, context?: ExtensionRpcRequestContext): Promise<unknown> {
		return requestExtensionRpc(this.extensions, name, data, context, () => this.assertActive());
	}

	/** `read_extension_state` (senpi#7107): an observable handler, called with no request context. */
	async readObservableState(request: { name: string; data: unknown; sessionNamed: boolean }): Promise<unknown> {
		return readObservableExtensionState(this.extensions, request, () => this.assertActive());
	}

	/**
	 * Request a graceful shutdown. Called by extension tools and event handlers.
	 * The actual shutdown behavior is provided by the mode via bindExtensions().
	 */
	shutdown(): void {
		this.shutdownHandler();
	}

	getActiveTools(): string[] {
		this.assertActive();
		// The active set belongs to the loop; a runner without a session has none to report.
		if (this.sessionManager === undefined) return [];
		return this.runtime.getActiveTools();
	}

	private boundSessionManager(): SessionManager {
		if (this.sessionManager === undefined) throw loopSideUnbound("sessionManager");
		return this.sessionManager;
	}

	/**
	 * Create an ExtensionContext for use in event handlers and tool execution.
	 * Context values are resolved at call time, so changes via bindCore/bindUI are reflected.
	 */
	createContext(excludeBeforeProviderRequestExtensionPath?: string): ExtensionContext {
		const runner = this;
		const getModel = this.getModel;
		const getServiceTier = this.getServiceTier;
		const getEffectiveServiceTier = this.getEffectiveServiceTier;
		const getScopedModels = this.getScopedModels;
		let compactionSignal: AbortSignal | undefined;
		const context: ExtensionContext = {
			offload: (id: string, args: unknown, options?: OffloadOptions) => {
				runner.assertActive();
				if (runner.offloadFn === undefined)
					return Promise.reject(new Error(`offload_unavailable: no session backs this context (offload ${id})`));
				return runner.offloadFn(id, args, options);
			},
			get ui() {
				runner.assertActive();
				return runner.currentUIContext();
			},
			get mode() {
				runner.assertActive();
				return runner.mode;
			},
			get hasUI() {
				runner.assertActive();
				return runner.hasUI();
			},
			get cwd() {
				runner.assertActive();
				return runner.cwd;
			},
			get agentDir() {
				runner.assertActive();
				return runner.getAgentDirFn();
			},
			get instructionScope() {
				runner.assertActive();
				return runner.getInstructionScopeFn?.();
			},
			get loadedExtensionPaths() {
				runner.assertActive();
				return runner.extensions.map((extension) => extension.resolvedPath);
			},
			get sessionManager() {
				runner.assertActive();
				return runner.boundSessionManager();
			},
			get goalStoreFile() {
				runner.assertActive();
				return goalFilePath(goalStoreRef(runner.boundSessionManager(), runner.cwd));
			},
			get browserEngine() {
				runner.assertActive();
				return runner.getBrowserEngineFn();
			},
			get sessionEnv() {
				runner.assertActive();
				return runner.getSessionEnvFn();
			},
			get session() {
				runner.assertActive();
				return sessionFacts(runner.getSessionGrantsFn());
			},
			get telemetryPermitted() {
				runner.assertActive();
				return runner.getTelemetryPermittedFn();
			},
			get deviceFiles() {
				runner.assertActive();
				return runner.getDeviceFilesFn();
			},
			get modelRegistry() {
				runner.assertActive();
				return runner.modelRegistry;
			},
			get model() {
				runner.assertActive();
				return getModel();
			},
			get serviceTier() {
				runner.assertActive();
				return getServiceTier();
			},
			get effectiveServiceTier() {
				runner.assertActive();
				return getEffectiveServiceTier();
			},
			get scopedModels() {
				runner.assertActive();
				return getScopedModels();
			},
			get thinkingLevel() {
				runner.assertActive();
				return runner.runtime.getThinkingLevel();
			},
			isIdle: () => {
				runner.assertActive();
				return runner.isIdleFn();
			},
			engineTurnsHeld: () => {
				runner.assertActive();
				return runner.engineTurnsHeldFn();
			},
			noteHeldWake: (source) => {
				runner.assertActive();
				runner.noteHeldWakeFn(source);
			},
			getPauseState: () => {
				runner.assertActive();
				return runner.pauseActions.getPauseState?.() ?? { pauseSeq: 0, holds: [] };
			},
			fenceRun: (runRef) => {
				runner.assertActive();
				runner.pauseActions.fenceRun?.(runRef);
			},
			releaseRunFence: (runRef) => {
				runner.assertActive();
				runner.pauseActions.releaseRunFence?.(runRef);
			},
			registerRunBackgroundJob: (job) => {
				runner.assertActive();
				return runner.registerRunBackgroundJobFn?.(job) ?? (() => {});
			},
			stopSession: (requestedBy) => {
				runner.assertActive();
				return runner.emitSessionStop(requestedBy);
			},
			isProjectTrusted: () => {
				runner.assertActive();
				return runner.isProjectTrustedFn();
			},
			refreshProjectTrust: async () => {
				runner.assertActive();
				return runner.refreshProjectTrustFn ? await runner.refreshProjectTrustFn() : runner.isProjectTrustedFn();
			},
			get signal() {
				runner.assertActive();
				return runner.getSignalFn();
			},
			get kernelTools() {
				runner.assertActive();
				const tools = activeKernelTools();
				if (!tools) return undefined;
				return {
					capabilities: tools.capabilities,
					describe: (names) => tools.describe(names),
					invoke: (request, options) => {
						runner.assertActive();
						return tools.invoke(request, {
							...(options && ("aborted" in options ? { signal: options } : options)),
							invoker: activeKernelToolInvoker() ?? {
								sessionId: runner.boundSessionManager().getSessionId(),
							},
						});
					},
				} satisfies ExtensionKernelTools;
			},
			get evalHandleHost() {
				runner.assertActive();
				return runner.runtime.evalHandleHost;
			},
			resolveSecretForFill: (request, signal) => {
				runner.assertActive();
				return runner.runtime.secretResolvers.resolve(request, runner.runtime.secretScrub, signal);
			},
			abort: (source) => {
				runner.assertActive();
				runner.abortFn(source);
			},
			hasPendingMessages: () => {
				runner.assertActive();
				return runner.hasPendingMessagesFn();
			},
			hasQueuedPersonInput: () => {
				runner.assertActive();
				return runner.hasQueuedPersonInputFn();
			},
			get requestReload() {
				runner.assertActive();
				return runner.reloadHandler ? () => runner.requestReload() : undefined;
			},
			get checkReloadVeto() {
				runner.assertActive();
				const probe = runner.checkReloadVetoFn;
				return probe ? () => probe() : undefined;
			},
			isCompacting: () => {
				runner.assertActive();
				return runner.isCompactingFn();
			},
			shutdown: () => {
				runner.assertActive();
				runner.shutdownHandler();
			},
			getContextUsage: () => {
				runner.assertActive();
				return runner.getContextUsageFn();
			},
			getCompactionSettings: () => {
				runner.assertActive();
				return runner.getCompactionSettingsFn();
			},
			get getCompactionModel() {
				runner.assertActive();
				return runner.getCompactionModelFn
					? () => {
							runner.assertActive();
							return runner.getCompactionModelFn?.();
						}
					: undefined;
			},
			getPromptCacheSafeWaitSeconds: () => {
				runner.assertActive();
				return runner.getPromptCacheSafeWaitSecondsFn();
			},
			getPromptCacheGoalBackstopMaxSeconds: () => {
				runner.assertActive();
				return runner.getPromptCacheGoalBackstopMaxSecondsFn();
			},
			getPromptCacheKeepAliveSettings: () => {
				runner.assertActive();
				return runner.getPromptCacheKeepAliveSettingsFn();
			},
			onUserActivity: (listener) => {
				runner.assertActive();
				const unsubscribe = runner.onUserActivityFn?.((kind) => {
					try {
						listener(kind);
					} catch (error) {
						runner.emitError({
							extensionPath: excludeBeforeProviderRequestExtensionPath ?? RUNTIME_EXTENSION_PATH,
							event: "user_activity",
							...extensionFailureFields(error),
						});
					}
				});
				return runner.runtime.trackEventBusSubscription(unsubscribe ?? (() => {}));
			},
			getLookAtSettings: () => {
				runner.assertActive();
				return runner.getLookAtSettingsFn();
			},
			getAskUserSettings: () => {
				runner.assertActive();
				return runner.getAskUserSettingsFn();
			},
			afterSessionStart: (publish) => {
				runner.assertActive();
				runner.sessionStartTurns.admit(() => runner.runAfterSessionStart(publish));
			},
			getImageSettings: () => {
				runner.assertActive();
				return runner.getImageSettingsFn();
			},
			get sessionSettings() {
				runner.assertActive();
				return runner.sessionSettingsFn;
			},
			compact: (options) => {
				runner.assertActive();
				runner.compactFn(options);
			},
			prepareProviderRequest: async (messages, options) => {
				runner.assertActive();
				return runner.prepareProviderRequest(messages, excludeBeforeProviderRequestExtensionPath, options);
			},
			getPromptCachePrefixRequest: async (options) => {
				runner.assertActive();
				const build = runner.getPromptCachePrefixRequestFn;
				if (build === undefined) return { status: "skipped", reason: "the host builds no prompt-cache prefix" };
				return await build(options);
			},
			beginCompaction: (options) => {
				runner.assertActive();
				compactionSignal = runner.beginCompactionFn?.(options);
				return compactionSignal;
			},
			updateCompaction: (options) => {
				runner.assertActive();
				runner.updateCompactionFn?.({ ...options, signal: options.signal ?? compactionSignal });
			},
			endCompaction: (options) => {
				runner.assertActive();
				runner.endCompactionFn?.({ ...options, signal: options.signal ?? compactionSignal });
			},
			getMessageRevision: () => {
				runner.assertActive();
				return runner.getMessageRevisionFn();
			},
			applyCompaction: (precomputed, options) => {
				runner.assertActive();
				return runner.applyCompactionFn(precomputed, { ...options, signal: options.signal ?? compactionSignal });
			},
			getSystemPrompt: () => {
				runner.assertActive();
				return runner.getSystemPromptFn();
			},
			getSystemPromptStablePrefix: () => {
				runner.assertActive();
				return runner.getSystemPromptStablePrefixFn();
			},
			getSystemPromptOptions: () => {
				runner.assertActive();
				return runner.getSystemPromptOptionsFn();
			},
			getLoadedHookSources: () => {
				runner.assertActive();
				return runner.getLoadedHookSourcesFn();
			},
			getRegisteredMcpServers: () => {
				runner.assertActive();
				return runner.getRegisteredMcpServers();
			},
			extensionConnectsMcpServers: () => {
				runner.assertActive();
				return runner.extensionConnectsMcpServers();
			},
		};
		if (this.questionInput) {
			bindQuestionInput(context, () => {
				runner.assertActive();
				// The answer's own sendUserMessage follows synchronously and takes this token at admission.
				runner.personAnswerPending = true;
				queueMicrotask(() => {
					runner.personAnswerPending = false;
				});
				runner.questionInput?.();
			});
		}
		if (this.sessionManager === undefined) {
			withoutSession(context, this.sessionlessBoundMembers);
			const call = this.loopHookCallFn?.();
			if (call !== undefined)
				Object.defineProperties(context, {
					sessionManager: { configurable: true, enumerable: true, value: call.sessionManager },
					signal: { configurable: true, enumerable: true, value: call.signal },
					isIdle: { configurable: true, enumerable: true, value: call.isIdle },
					hasPendingMessages: { configurable: true, enumerable: true, value: call.hasPendingMessages },
					ui: { configurable: true, enumerable: true, value: withLoopNotices(context.ui, call.notify) },
				});
		}
		return context;
	}

	/**
	 * Create the context for executing the tool call `toolCallId`: the extension context plus
	 * `tools` and `executeTool()`. `signal` is the default signal of nested calls. `baseContext`
	 * is a per-invocation context the host already created (senpi: it carries `steeringSignal`);
	 * it must be a fresh object because the tool properties are defined on it.
	 */
	createToolContext(
		toolCallId: string,
		signal: AbortSignal | undefined,
		baseContext: ExtensionContext = this.createContext(),
	): ExtensionToolContext {
		const runner = this;
		// One context per call, so this numbers the results the call reports.
		let reportedResults = 0;
		const sessionTool = this.sessionToolFor?.(toolCallId);
		// createContext() returns a fresh object, so adding properties does not affect other contexts.
		return Object.defineProperties(baseContext as ExtensionToolContext, {
			...(sessionTool
				? {
						executeSessionTool: {
							value: (name: string, args: unknown, options?: ExecuteToolOptions) => {
								runner.assertActive();
								return sessionTool(name, args, options);
							},
						},
					}
				: {}),
			issuedByModel: { value: runner.isModelIssuedToolCallFn(toolCallId) },
			promptSurface: {
				get() {
					return runner.promptSurfaceOfFn(toolCallId);
				},
			},
			inlineHtml: {
				get() {
					return runner.inlineHtmlOfFn(toolCallId);
				},
			},
			tools: {
				get() {
					runner.assertActive();
					return runner.getCallableToolsFn();
				},
			},
			executeTool: {
				value: async (name: string, args: unknown, options: ExecuteToolOptions = {}) => {
					runner.assertActive();
					if (!runner.executeToolFn) {
						return {
							toolCall: { type: "toolCall", id: `${toolCallId}/0`, name, arguments: {} },
							result: {
								content: [{ type: "text", text: "Nested tool calls are not available in this context" }],
								details: {},
							},
							isError: true,
						};
					}
					return runner.executeToolFn(toolCallId, name, args, { ...options, signal: options.signal ?? signal });
				},
			},
			reportToolResult: {
				value: async (report: ReportedToolResult) => {
					runner.assertActive();
					return emitReportedToolResult(
						(event, options) => runner.emitToolResult(event, options),
						toolCallId,
						++reportedResults,
						report,
					);
				},
			},
		});
	}

	createCommandContext(): ExtensionCommandContext {
		// Use property descriptors instead of object spread so the guarded getters from
		// createContext() stay lazy. A spread would eagerly read them once and freeze the
		// old values into the returned object, bypassing stale-instance checks.
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this.createContext()),
		) as ExtensionCommandContext;
		context.waitForIdle = () => {
			this.assertActive();
			return this.waitForIdleFn();
		};
		context.newSession = (options) => {
			this.assertActive();
			return this.newSessionHandler(options);
		};
		context.fork = (entryId, options) => {
			this.assertActive();
			return this.forkHandler(entryId, options);
		};
		context.navigateTree = (targetId, options) => {
			this.assertActive();
			if (typeof targetId === "string") return this.navigateTreeHandler(targetId, options);
			const { entryId, ...navigationOptions } = targetId;
			return this.navigateTreeHandler(entryId, navigationOptions);
		};
		context.editAssistantMessage = (entryId, text, options) => {
			this.assertActive();
			return this.editAssistantMessageHandler(entryId, text, options);
		};
		context.editUserMessage = (entryId, text, options) => {
			this.assertActive();
			return this.editUserMessageHandler(entryId, text, options);
		};
		context.switchSession = (sessionPath, options) => {
			this.assertActive();
			return this.switchSessionHandler(sessionPath, options);
		};
		context.reload = () => {
			this.assertActive();
			return this.requestReload();
		};
		return context;
	}

	async emitBoundary(
		baseEvent: BoundaryBaseEvent,
		buildContext: (entries: SessionBoundaryDraft[]) => BoundaryContextPreview | Promise<BoundaryContextPreview>,
	): Promise<BoundaryDispatchResult> {
		const ctx = this.createContext();
		let entries: SessionBoundaryDraft[] = [];
		let shouldContinue = false;
		// Reported only when the runner retires before its first preview build completes.
		let context: BoundaryContextPreview = {
			contextEntries: [],
			contextMessages: [],
			llmMessages: [],
			pendingMessages: [],
			canContinue: false,
		};
		const retired = (): BoundaryDispatchResult => ({ entries: [], continue: false, context, valid: false });
		try {
			context = await buildContext(entries);
		} catch (err) {
			if (!this.isActive) return retired();
			throw err;
		}
		let valid = true;
		const handlers = this.dropsLoopEvent(baseEvent.type) ? [] : flattenHandlers(this.extensions, baseEvent.type);

		// Boundary handlers hold the agent loop's turn end and the run's settle, so they run under the same host budget
		// as the lifecycle events and the turn deadline can release them (senpi#3650).
		return this.walkHandlers<BoundaryDispatchResult>({
			event: baseEvent.type,
			length: handlers.length,
			extensionPath: (index) => entryAt(handlers, index).path,
			halted: () => !this.isActive,
			start: (index) => {
				const event = {
					...baseEvent,
					entries,
					continue: shouldContinue,
					context,
				} as TurnEndEvent | AgentBeforeSettleEvent;
				return entryAt(handlers, index).handler(event, ctx);
			},
			settle: async (index, outcome) => {
				if (!this.isActive) return;
				const { path } = entryAt(handlers, index);
				if (outcome.ok) {
					const handlerResult = outcome.value as BoundaryResult | undefined;
					if (handlerResult?.entries !== undefined) entries = handlerResult.entries;
					if (handlerResult?.continue !== undefined) shouldContinue = handlerResult.continue;
				} else {
					this.reportHandlerFailure(path, baseEvent.type, outcome.error);
				}
				try {
					context = await buildContext(entries);
					valid = true;
				} catch (err) {
					if (!this.isActive) return;
					valid = false;
					this.emitError({
						extensionPath: path,
						event: baseEvent.type,
						...extensionFailureFields(err),
						error: `Invalid boundary entries: ${err instanceof Error ? err.message : String(err)}`,
					});
				}
			},
			skip: (index, verdict, budget) =>
				this.reportStoppedHandler(entryAt(handlers, index).path, baseEvent.type, verdict, budget),
			finish: () =>
				valid && this.isActive ? { entries, continue: shouldContinue, context, valid: true } : retired(),
		});
	}

	private isSessionBeforeEvent(event: RunnerEmitEvent): event is SessionBeforeEvent {
		return (
			event.type === "session_before_switch" ||
			event.type === "session_before_fork" ||
			event.type === "session_before_reload" ||
			event.type === "session_before_compact" ||
			event.type === "session_before_tree"
		);
	}

	/**
	 * Host budget for `session_shutdown` handlers, read from settings once per
	 * shutdown emission (teardown runs once per runner, so a settings edit takes
	 * effect without a reload). A malformed value must never break teardown, so
	 * an invalid setting is reported and the shipped defaults are used.
	 */
	/**
	 * The next `quit` emission ends in process exit, so its handlers share the total quit budget (senpi#3711). A quit
	 * that keeps the process alive (closing one session on an RPC host) keeps only the per-handler limits.
	 */
	armProcessExitBudget(): void {
		this.processExitRequestedAt ??= Date.now();
	}

	private resolveSessionShutdownBudget(): SessionShutdownBudget {
		try {
			const settings = SettingsManager.create(this.cwd, this.getAgentDirFn(), {
				projectTrusted: this.isProjectTrustedFn(),
			});
			return {
				handler: {
					warnMs: settings.getSessionShutdownHandlerWarnMs(),
					timeoutMs: settings.getSessionShutdownHandlerTimeoutMs(),
				},
				quitMs: settings.getSessionShutdownQuitBudgetMs(),
			};
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			console.warn(
				`Using the default session_shutdown handler budget (warn ${DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS}ms, hard cap ${DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS}ms, quit ${DEFAULT_SESSION_SHUTDOWN_QUIT_BUDGET_MS}ms): ${message}`,
			);
			return {
				handler: {
					warnMs: DEFAULT_SESSION_SHUTDOWN_HANDLER_WARN_MS,
					timeoutMs: DEFAULT_SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
				},
				quitMs: DEFAULT_SESSION_SHUTDOWN_QUIT_BUDGET_MS,
			};
		}
	}

	/**
	 * Runs one `session_shutdown` handler under the host budget. The handler sees
	 * the budget through `event.signal`, which this runner aborts at the hard cap;
	 * the host then stops waiting (the handler itself keeps running detached),
	 * reports an extension error and lets teardown continue with the next handler.
	 * Handler rejections are rethrown so emit()'s existing error path reports them
	 * exactly as before.
	 */
	private async runSessionShutdownHandler(
		extensionPath: string,
		event: SessionShutdownEvent,
		handler: (...args: unknown[]) => Promise<unknown>,
		{ budget, endsAtQuitDeadline }: QuitHandlerBudget,
	): Promise<void> {
		const startedAt = Date.now();
		const outcome = await runBudgetedHandler({
			extensionPath,
			event: "session_shutdown",
			budget,
			run: (signal) => handler({ ...event, signal }, this.createContext(extensionPath)),
			onStall: (stall) => {
				if (stall.stage !== "warn") return;
				const capNote = budget.timeoutMs > 0 ? ` (hard cap ${budget.timeoutMs}ms)` : "";
				console.warn(
					`Extension ${extensionPath} is still running its session_shutdown handler after ${stall.elapsedMs}ms${capNote}.`,
				);
			},
		});
		if (outcome.kind === "failed") throw outcome.error;
		if (outcome.kind === "timed_out" && endsAtQuitDeadline) {
			console.warn(
				`Extension ${extensionPath} session_shutdown handler overran the quit budget after ${Date.now() - startedAt}ms; quitting without it.`,
			);
		} else if (outcome.kind === "timed_out") {
			this.emitError({
				extensionPath,
				event: "session_shutdown",
				error: `handler timed out after ${budget.timeoutMs}ms`,
			});
		}
	}

	emitHeldWakesReleased(sources: Record<string, number>): Promise<void> {
		return this.emit({ type: "held_wakes_released", sources });
	}

	/** A runner without a session manager has no loop, so it dispatches no `loop` event (senpi#5231). */
	private dropsLoopEvent(type: ExtensionEvent["type"]): boolean {
		return this.sessionManager === undefined && EXTENSION_EVENT_PLACEMENT[type] === "loop";
	}

	emit<TEvent extends RunnerEmitEvent>(event: TEvent): Promise<RunnerEmitResult<TEvent>> {
		if (this.dropsLoopEvent(event.type)) return Promise.resolve(undefined as RunnerEmitResult<TEvent>);
		// Not async: other events keep the exact microtask timing of a direct dispatch.
		// Turns requested from any session_start handler start after the last one returns (senpi#1972).
		if (event.type === "session_start") return this.sessionStartTurns.dispatch(() => this.dispatchEmit(event));
		if (QUEUED_LIFECYCLE_EVENTS.has(event.type)) {
			return this.dispatchLifecycle(event) as Promise<RunnerEmitResult<TEvent>>;
		}
		return this.dispatchEmit(event);
	}

	/**
	 * Move handlers carry state that exists nowhere else, so every failure (a throw, or a handler still running at the
	 * `session_shutdown` handler budget) is reported and returned: a `move` release refuses on an export failure, and
	 * the import hand-over keeps the moved state for the next open on an import failure.
	 */
	async emitSessionMove(event: SessionMoveEmission): Promise<readonly SessionMoveFailure[]> {
		const calls = (this.dropsLoopEvent(event.type) ? [] : flattenHandlers(this.extensions, event.type)).map(
			({ path, handler }) => ({
				extensionPath: path,
				call: (signal: AbortSignal) => handler({ ...event, signal }, this.createContext(path)),
			}),
		);
		const failures = await runSessionMoveHandlers(event.type, calls, this.resolveSessionShutdownBudget().handler);
		for (const failure of failures) this.emitError({ ...failure, event: event.type });
		return failures;
	}

	/**
	 * A full stop of the session (oh-my-openagent#14390): every `session_stop` handler runs under the `session_shutdown`
	 * handler budget, and one that fails or runs past it is reported under `failed` instead of holding the stop.
	 */
	async emitSessionStop(requestedBy: SessionStopEvent["requestedBy"]): Promise<SessionStopReport> {
		const calls = flattenHandlers(this.extensions, "session_stop").map(({ path, handler }) => ({
			extensionPath: path,
			call: (signal: AbortSignal) =>
				handler({ type: "session_stop", requestedBy, signal } satisfies SessionStopEvent, this.createContext(path)),
		}));
		const report = await runSessionStopHandlers(calls, this.resolveSessionShutdownBudget().handler);
		for (const owner of report.owners)
			for (const failure of owner.failed)
				if (failure.kind === "extension")
					this.emitError({ extensionPath: owner.extensionPath, event: "session_stop", error: failure.reason });
		return report;
	}

	private async dispatchEmit<TEvent extends RunnerEmitEvent>(
		event: TEvent,
		only?: (extensionPath: string) => boolean,
	): Promise<RunnerEmitResult<TEvent>> {
		let result: SessionBeforeEventResult | undefined;
		// Host-bounded events: a hung session_shutdown handler must not hold Ctrl+C / quit / reload / new / resume
		// hostage (agent lifecycle events take `dispatchLifecycle`, senpi#3650). Every other event still awaits its
		// handlers without a cap (ask-user and approval dialogs legitimately block).
		// The shutdown budget is resolved lazily so runners with no shutdown handler read no settings.
		const isSessionShutdown = event.type === "session_shutdown";
		if (isSessionShutdown) this.shutdownStarted = true;
		else if (event.type === "session_start" && !this.staleMessage) {
			this.shutdownStarted = false;
			reopenRunnerHandles(this);
		}
		let shutdownBudget: SessionShutdownBudget | undefined;
		let quitDeadline: QuitDeadline | undefined;
		const timer = event.type === "session_start" && openTimingEnabled() ? startOpenTimer("session_start") : undefined;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
			if (only !== undefined && !only(ext.path)) continue;
			for (const handler of handlers) {
				try {
					if (isSessionShutdown) {
						const shutdownEvent = event as SessionShutdownEvent;
						if (!shutdownBudget) {
							shutdownBudget = this.resolveSessionShutdownBudget();
							if (
								shutdownEvent.reason === "quit" &&
								this.processExitRequestedAt !== undefined &&
								shutdownBudget.quitMs > 0
							) {
								quitDeadline = new QuitDeadline(shutdownBudget.quitMs, Date.now, this.processExitRequestedAt);
							}
						}
						await this.runSessionShutdownHandler(
							ext.path,
							shutdownEvent,
							handler,
							quitDeadline?.budgetFor(shutdownBudget.handler) ?? {
								budget: shutdownBudget.handler,
								endsAtQuitDeadline: false,
							},
						);
						continue;
					}
					const handlerResult = await handler(event, this.createContext(ext.path));
					timer?.mark(basename(ext.path));

					if (event.type === "session_compact_requested" && handlerResult) {
						const served = handlerResult as SessionCompactRequestedResult;
						if (served.compaction) return served as RunnerEmitResult<TEvent>;
					}
					if (this.isSessionBeforeEvent(event) && handlerResult) {
						result = handlerResult as SessionBeforeEventResult;
						if (result.cancel) {
							return result as RunnerEmitResult<TEvent>;
						}
					}
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: event.type,
						...extensionFailureFields(err),
					});
				}
			}
		}

		return result as RunnerEmitResult<TEvent>;
	}

	async emitModelSelect(event: ModelSelectEvent): Promise<ModelSelectEventResult | undefined> {
		if (this.dropsLoopEvent("model_select")) return undefined;
		let result: ModelSelectEventResult | undefined;
		const promptGranted = grantHolds(this.getSessionGrantsFn(), SESSION_GRANT.extensionsPrompt);

		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("model_select");
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const keepsText = promptGranted || ext.policySafeHandlers?.has(handler) === true;
				try {
					// Re-read live prompt options per handler: an earlier handler that swaps
					// the active toolset (gpt-apply-patch) must let later handlers
					// (prompt-preset) rebuild from the post-swap tools in the same emission.
					const liveEvent: ModelSelectEvent = { ...event, systemPromptOptions: this.getSystemPromptOptionsFn() };
					const handlerResult = await handler(liveEvent, this.createContext(ext.path));
					// Without `extensions.prompt` a session takes prompt text only from policy-safe handlers (senpi#7944).
					if (handlerResult && keepsText) {
						const nextResult = handlerResult as ModelSelectEventResult;
						if (nextResult.systemPrompt !== undefined || nextResult.systemPromptName !== undefined) {
							const combinedResult: ModelSelectEventResult = {};
							if (nextResult.systemPrompt !== undefined) {
								combinedResult.systemPrompt = nextResult.systemPrompt;
							} else if (result?.systemPrompt !== undefined) {
								combinedResult.systemPrompt = result.systemPrompt;
							}
							if (nextResult.systemPromptName !== undefined) {
								combinedResult.systemPromptName = nextResult.systemPromptName;
							} else if (result?.systemPromptName !== undefined) {
								combinedResult.systemPromptName = result.systemPromptName;
							}
							result = combinedResult;
						}
					}
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: "model_select",
						...extensionFailureFields(err),
					});
				}
			}
		}

		return result;
	}

	emitMessageEnd(event: MessageEndEvent): Promise<AgentMessage | undefined> {
		let currentMessage = event.message;
		let modified = false;
		const entries = flattenHandlers(this.extensions, "message_end");
		return this.walkHandlers<AgentMessage | undefined>({
			event: "message_end",
			length: entries.length,
			extensionPath: (index) => entryAt(entries, index).path,
			start: (index) => {
				const { path, handler } = entryAt(entries, index);
				const currentEvent: MessageEndEvent = { ...event, message: currentMessage };
				return handler(currentEvent, this.createContext(path));
			},
			settle: (index, outcome) => {
				const { path } = entryAt(entries, index);
				if (!outcome.ok) {
					this.reportHandlerFailure(path, "message_end", outcome.error);
					return;
				}
				const handlerResult = outcome.value as MessageEndEventResult | undefined;
				if (!handlerResult?.message) return;
				if (handlerResult.message.role !== currentMessage.role) {
					this.emitError({
						extensionPath: path,
						event: "message_end",
						error: "message_end handlers must return a message with the same role",
					});
					return;
				}
				currentMessage = handlerResult.message;
				modified = true;
			},
			skip: (index, verdict, budget) =>
				this.reportStoppedHandler(entryAt(entries, index).path, "message_end", verdict, budget),
			finish: () => (modified ? currentMessage : undefined),
		});
	}

	async emitToolResult(
		event: ToolResultEvent,
		options: ToolEventDispatchOptions = {},
	): Promise<ToolResultEventResult | undefined> {
		const currentEvent: ToolResultEvent = { ...event };
		let modified = false;

		for (const { ext, handlers: own } of snapshotEventHandlers(this.extensions, "tool_result")) {
			const handlers = toolEventHandlers(
				ext,
				own,
				event.toolName,
				options,
				(index) => async () => options.forward?.toolResult(ext.path, index, currentEvent),
			);
			for (const handler of handlers) {
				const hookRun = this.beginToolHookRun(this.createContext(), {
					hookName: "PostToolUse",
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					extensionPath: ext.path,
				});
				let endStatus: ExtensionToolHookLifecycleStatus = "completed";
				let errorMessage: string | undefined;
				const toolResultSignal = hookRun.context.signal;
				try {
					const waited = await waitForToolHook({
						run: () => this.toolCallWork.track(handler(currentEvent, hookRun.context)),
						// A turn that was already aborted still runs its tool_result handlers (they record the aborted
						// result); only an abort that arrives during the wait ends it.
						signal: toolResultSignal?.aborted ? undefined : toolResultSignal,
						timeoutMs: toolResultHandlerTimeoutMs(ext.path),
					});
					if (waited.kind === "aborted") {
						endStatus = "failed";
						errorMessage = "interrupted";
						options.onHandlerFailure?.({ extensionPath: ext.path, error: errorMessage });
						continue;
					}
					if (waited.kind === "timed_out") {
						endStatus = "failed";
						errorMessage = `handler timed out after ${waited.elapsedMs}ms; the tool result continues without it`;
						this.emitError({ extensionPath: ext.path, event: "tool_result", error: errorMessage });
						options.onHandlerFailure?.({ extensionPath: ext.path, error: errorMessage });
						continue;
					}
					if (waited.kind === "failed") throw waited.error;
					const handlerResult = waited.value as ToolResultEventResult | undefined;
					if (!handlerResult) continue;

					if (handlerResult.content !== undefined) {
						currentEvent.content = handlerResult.content;
						// Structured content that is not replaced along with the content may no longer match it.
						if (handlerResult.structuredContent === undefined) delete currentEvent.structuredContent;
						modified = true;
					}
					if (handlerResult.details !== undefined) {
						currentEvent.details = handlerResult.details;
						modified = true;
					}
					if (handlerResult.structuredContent !== undefined) {
						currentEvent.structuredContent = handlerResult.structuredContent;
						modified = true;
					}
					if (handlerResult.isError !== undefined) {
						currentEvent.isError = handlerResult.isError;
						modified = true;
					}
					if (handlerResult.usage !== undefined) {
						currentEvent.usage = handlerResult.usage;
						modified = true;
					}
				} catch (err) {
					const failure = extensionFailureFields(err);
					endStatus = "failed";
					errorMessage = failure.error;
					this.emitError({
						extensionPath: ext.path,
						event: "tool_result",
						...failure,
					});
					options.onHandlerFailure?.({ extensionPath: ext.path, error: failure.error });
				} finally {
					hookRun.end(endStatus, errorMessage);
				}
			}
		}

		if (!modified) {
			return undefined;
		}

		return {
			content: currentEvent.content,
			details: currentEvent.details,
			structuredContent: currentEvent.structuredContent,
			isError: currentEvent.isError,
			usage: currentEvent.usage,
		};
	}

	async emitToolCall(
		event: ToolCallEvent,
		options: ToolEventDispatchOptions = {},
	): Promise<ToolCallEventResult | undefined> {
		let result: ToolCallEventResult | undefined;

		for (const { ext, handlers: own } of snapshotEventHandlers(this.extensions, "tool_call")) {
			const handlers = toolEventHandlers(
				ext,
				own,
				event.toolName,
				options,
				// The forwarder carries the event only, never the call's signal (senpi#6679 L1): a handler served on the
				// loop side of a forward sees the loop-hook signal, the exception ToolEventDispatchOptions.signal documents.
				(index) => async () => options.forward?.toolCall(ext.path, index, event),
			);
			for (const handler of handlers) {
				const baseContext = this.createContext();
				if (options.signal !== undefined) {
					const callSignal = combinedToolCallSignal(options.signal, baseContext.signal);
					Object.defineProperty(baseContext, "signal", {
						get: () => callSignal,
						configurable: true,
						enumerable: true,
					});
				}
				const hookRun = this.beginToolHookRun(baseContext, {
					hookName: "PreToolUse",
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					extensionPath: ext.path,
				});
				let endStatus: ExtensionToolHookLifecycleStatus = "completed";
				let errorMessage: string | undefined;
				try {
					// No deadline: a tool_call handler may hold an approval prompt open. The turn's abort still ends the wait,
					// and the tool then does not run.
					const waited = await waitForToolHook({
						run: () => this.toolCallWork.track(handler(event, hookRun.context)),
						signal: hookRun.context.signal,
						timeoutMs: 0,
					});
					if (waited.kind === "aborted") {
						endStatus = "blocked";
						return { block: true, reason: "Operation aborted" };
					}
					if (waited.kind === "failed") throw waited.error;
					const handlerResult = waited.kind === "settled" ? waited.value : undefined;

					if (handlerResult) {
						result = handlerResult as ToolCallEventResult;
						if (result.block) {
							endStatus = "blocked";
							return result;
						}
					}
				} catch (err) {
					endStatus = "failed";
					errorMessage = err instanceof Error ? err.message : String(err);
					throw err;
				} finally {
					hookRun.end(endStatus, errorMessage);
				}
			}
		}

		// Serving one forwarded handler (`only`) is part of a chain that ends where the call runs, which emits it once.
		if (options.only !== undefined) return result;
		return (await this.emitToolCallReady(event, options.signal)) ?? result;
	}

	/**
	 * `tool_call_ready` for a call its whole `tool_call` chain let run, or that no `tool_call` handler was asked about
	 * (senpi#7232): a deep copy of the arguments the call runs with, awaited before it runs. The turn's or the call's
	 * abort ends the wait and blocks the call, as it does for a `tool_call` handler.
	 */
	async emitToolCallReady(event: ToolCallEvent, signal?: AbortSignal): Promise<ToolCallEventResult | undefined> {
		if (!this.hasHandlers("tool_call_ready")) return undefined;
		const waited = await waitForToolHook({
			run: () =>
				this.toolCallWork.track(
					this.emit({
						type: "tool_call_ready",
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
						input: structuredClone(event.input),
					}),
				),
			signal: combinedToolCallSignal(signal, this.createContext().signal),
			timeoutMs: 0,
		});
		if (waited.kind === "aborted") return { block: true, reason: "Operation aborted" };
		if (waited.kind === "failed") throw waited.error;
		return undefined;
	}

	async emitUserBash(event: UserBashEvent): Promise<UserBashEventResult | undefined> {
		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "user_bash")) {
			for (const handler of handlers) {
				try {
					const handlerResult = await handler(event, this.createContext());
					if (handlerResult === undefined) continue;
					if (!isUserBashEventResult(handlerResult)) {
						throw new Error(
							"Invalid user_bash handler result: return undefined for local execution or exactly one valid { operations } or { result } object",
						);
					}
					return handlerResult;
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: "user_bash",
						...extensionFailureFields(err),
					});
					throw err;
				}
			}
		}

		return undefined;
	}

	/**
	 * Run the request-time transforms in two phases. `context` handlers see the conversation
	 * only and the runner restores the prompt and tool state after each; `context_with_system`
	 * handlers then see the full transcript and their output is used as returned.
	 */
	async emitContext(
		messages: AgentMessage[],
		excludeExtensionPath?: string,
		source: ContextEvent["source"] = "agent",
	): Promise<AgentMessage[]> {
		return dispatchContextMessages(messages, {
			contextHandlers: this.dropsLoopEvent("context") ? [] : snapshotEventHandlers(this.extensions, "context"),
			contextWithSystemHandlers: this.dropsLoopEvent("context_with_system")
				? []
				: snapshotEventHandlers(this.extensions, "context_with_system"),
			createContext: (path) => this.createContext(path),
			emitError: (error) => this.emitError(error),
			excludeExtensionPath,
			source,
		});
	}

	async prepareProviderRequest(
		messages: AgentMessage[],
		excludeExtensionPath?: string,
		options?: { allowServerSearch?: boolean },
	): Promise<ProviderRequestPreparation> {
		const transformedMessages = await this.emitContext(messages, excludeExtensionPath, "projection");
		return {
			messages: transformedMessages,
			transformPayload: async (payload, model) =>
				await this.emitBeforeProviderRequest(
					options?.allowServerSearch ? payload : disableServerSearch(payload),
					excludeExtensionPath,
					model === undefined ? undefined : { model },
				),
			transformHeaders: async (headers) => await this.emitBeforeProviderHeaders(headers),
		};
	}

	async emitBeforeProviderRequest(
		payload: unknown,
		excludeExtensionPath?: string,
		request?: { model: Model<Api>; headers?: ProviderHeaders },
		hand?: HandRequestHookDispatch,
	): Promise<unknown> {
		let currentPayload = payload;

		// A hand running a hosted loop's request hooks (CK21) names whose handlers run; it has no loop of its own, so the
		// sessionless drop does not apply to that explicit dispatch. Every other caller keeps the dispatch it had.
		const requestHandlers =
			hand !== undefined
				? snapshotEventHandlers(this.extensions, "before_provider_request").filter(({ ext }) => hand.only(ext.path))
				: this.dropsLoopEvent("before_provider_request")
					? []
					: snapshotEventHandlers(this.extensions, "before_provider_request");
		for (const { ext, handlers } of requestHandlers) {
			if (ext.path === excludeExtensionPath) continue;
			for (const handler of handlers) {
				try {
					const event: BeforeProviderRequestEvent = {
						type: "before_provider_request",
						payload: currentPayload,
						...(request ? { model: request.model } : {}),
						...(request?.headers === undefined ? {} : { headers: request.headers }),
						...(hand?.model === undefined ? {} : { model: hand.model }),
					};
					const handlerResult = await handler(event, this.createContext(ext.path));
					if (handlerResult !== undefined) {
						currentPayload = handlerResult;
					}
				} catch (err) {
					if (isProviderRequestRefusal(err)) throw err;
					this.emitError({
						extensionPath: ext.path,
						event: "before_provider_request",
						...extensionFailureFields(err),
					});
				}
			}
		}

		return currentPayload;
	}

	async emitBeforeProviderHeaders(headers: ProviderHeaders): Promise<ProviderHeaders> {
		const headerHandlers = this.dropsLoopEvent("before_provider_headers")
			? []
			: snapshotEventHandlers(this.extensions, "before_provider_headers");
		for (const { ext, handlers } of headerHandlers) {
			for (const handler of handlers) {
				try {
					// Handlers mutate `headers` in place; the return value is ignored.
					const event: BeforeProviderHeadersEvent = {
						type: "before_provider_headers",
						headers,
					};
					await handler(event, this.createContext(ext.path));
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: "before_provider_headers",
						...extensionFailureFields(err),
					});
				}
			}
		}

		return headers;
	}

	/** Paths of the extensions the loader shipped: in-tree builtins, bundled modules and generated global-default shims. */
	getBuiltinProvenancePaths(): Set<string> {
		return new Set(this.extensions.filter((ext) => ext.sourceInfo.source === "builtin").map((ext) => ext.path));
	}

	/** Use the loader's provenance, including bundled modules and generated global-default shims. */
	getThirdPartySessionStartPaths(): string[] {
		return this.extensions
			.filter((ext) => ext.sourceInfo.source !== "builtin" && (ext.handlers.get("session_start")?.length ?? 0) > 0)
			.map((ext) => ext.path);
	}

	/** Paths of extensions with a `before_agent_start` handler not registered `{ previewSafe: true }`. */
	getPreviewUnsafeBeforeAgentStartPaths(): string[] {
		const paths: string[] = [];
		for (const ext of this.extensions) {
			const handlers = ext.handlers.get("before_agent_start") ?? [];
			if (handlers.some((handler) => ext.previewSafeHandlers?.has(handler) !== true)) paths.push(ext.path);
		}
		return paths;
	}

	async emitBeforeAgentStart(
		prompt: string,
		images: ImageContent[] | undefined,
		systemPrompt: string,
		systemPromptOptions: BuildSystemPromptOptions,
		options: {
			readonly preview?: boolean;
			readonly signal?: AbortSignal;
			readonly trigger?: BeforeAgentStartEvent["trigger"];
			/** Dispatch only to these extensions (a hand running a hosted loop's user hooks, S33); absent: all. */
			readonly only?: (extensionPath: string) => boolean;
			/** Internal size accounting; observes only preview composition, never real turns. */
			readonly observePrompt?: (contribution: {
				readonly path: string;
				readonly before: string;
				readonly after: string;
				readonly parts?: readonly DynamicSystemPromptPart[];
			}) => void;
		} = {},
	): Promise<BeforeAgentStartCombinedResult | undefined> {
		let currentSystemPrompt = systemPrompt;
		const messages: NonNullable<BeforeAgentStartEventResult["message"]>[] = [];
		let systemPromptModified = false;
		let stableLength = systemPrompt.length;
		const promptGranted = grantHolds(this.getSessionGrantsFn(), SESSION_GRANT.extensionsPrompt);

		dispatch: for (const { ext, handlers } of beforeAgentStartDispatchOrder(this.extensions)) {
			if (options.only !== undefined && !options.only(ext.path)) continue;
			for (const handler of handlers) {
				if (options.signal?.aborted === true) break dispatch;
				// A preview reaches only handlers that declared themselves side-effect free (senpi#2115).
				if (options.preview === true && ext.previewSafeHandlers?.has(handler) !== true) continue;
				try {
					// Keep guarded context getters lazy while giving each handler its
					// own legacy omitted-signal ownership slot.
					const ctx = Object.defineProperties(
						{},
						Object.getOwnPropertyDescriptors(this.createContext(ext.path)),
					) as ExtensionContext;
					// Defined, not assigned: on a runner without a session the copied member is a loop-side getter.
					Object.defineProperty(ctx, "getSystemPrompt", {
						configurable: true,
						enumerable: true,
						writable: true,
						value: () => {
							this.assertActive();
							return currentSystemPrompt;
						},
					});
					const event: BeforeAgentStartEvent = {
						type: "before_agent_start",
						prompt,
						trigger: options.trigger ?? "prompt",
						images,
						systemPrompt: currentSystemPrompt,
						systemPromptOptions,
						...(options.preview === true ? { preview: true } : {}),
					};
					const promptBefore = currentSystemPrompt;
					const handlerResult = await handler(event, ctx);
					let parts: readonly DynamicSystemPromptPart[] | undefined;

					// The handler runs either way; without `extensions.prompt` the text of one not declared
					// policy-safe is discarded, its system prompt and its message alike (senpi#7944).
					if (handlerResult && (promptGranted || ext.policySafeHandlers?.has(handler) === true)) {
						const result = handlerResult as BeforeAgentStartEventResult;
						if (result.message) {
							messages.push(result.message);
						}
						if (result.systemPrompt !== undefined) {
							const cache =
								result.systemPromptCache ?? (ext.path.startsWith("<builtin:") ? "stable" : "volatile");
							stableLength =
								cache === "stable" && stableLength === currentSystemPrompt.length
									? result.systemPrompt.length
									: Math.min(stableLength, sharedPrefixLength(currentSystemPrompt, result.systemPrompt));
							currentSystemPrompt = result.systemPrompt;
							systemPromptModified = true;
							parts = result.systemPromptParts;
						}
					}
					if (options.preview === true) {
						options.observePrompt?.({
							path: ext.path,
							before: promptBefore,
							after: currentSystemPrompt,
							...(parts === undefined ? {} : { parts }),
						});
					}
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: "before_agent_start",
						...extensionFailureFields(err),
					});
				}
			}
		}

		if (messages.length > 0 || systemPromptModified) {
			return {
				messages: messages.length > 0 ? messages : undefined,
				systemPrompt: systemPromptModified ? currentSystemPrompt : undefined,
				...(systemPromptModified && stableLength < currentSystemPrompt.length
					? { systemPromptStablePrefix: currentSystemPrompt.slice(0, stableLength) }
					: {}),
			};
		}

		return undefined;
	}

	async emitResourcesDiscover(
		cwd: string,
		reason: ResourcesDiscoverEvent["reason"],
	): Promise<{
		skillPaths: DiscoveredResourceEntry[];
		promptPaths: DiscoveredResourceEntry[];
		themePaths: DiscoveredResourceEntry[];
		hookPaths: DiscoveredResourceEntry[];
		skillAllowList?: readonly string[];
	}> {
		let skillAllowList: readonly string[] | undefined;
		const skillPaths: DiscoveredResourceEntry[] = [];
		const promptPaths: DiscoveredResourceEntry[] = [];
		const themePaths: DiscoveredResourceEntry[] = [];
		const hookPaths: DiscoveredResourceEntry[] = [];
		const toEntry = (entry: ResourceDiscoverEntry, extensionPath: string): DiscoveredResourceEntry =>
			typeof entry === "string"
				? { path: entry, extensionPath }
				: entry.scope === undefined
					? { path: entry.path, extensionPath }
					: { path: entry.path, extensionPath, scope: entry.scope };

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "resources_discover")) {
			for (const handler of handlers) {
				try {
					const event: ResourcesDiscoverEvent = { type: "resources_discover", cwd, reason, scopedEntries: true };
					const handlerResult = await handler(event, this.createContext(ext.path));
					const result = handlerResult as ResourcesDiscoverResult | undefined;

					if (result?.skillPaths?.length) {
						skillPaths.push(...result.skillPaths.map((entry) => toEntry(entry, ext.path)));
					}
					if (result?.promptPaths?.length) {
						promptPaths.push(...result.promptPaths.map((entry) => toEntry(entry, ext.path)));
					}
					if (result?.themePaths?.length) {
						themePaths.push(...result.themePaths.map((entry) => toEntry(entry, ext.path)));
					}
					if (result?.hookPaths?.length) {
						hookPaths.push(...result.hookPaths.map((entry) => toEntry(entry, ext.path)));
					}
					if (result?.skillAllowList !== undefined) {
						skillAllowList = narrowSkillAllowList(skillAllowList, result.skillAllowList);
					}
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: "resources_discover",
						...extensionFailureFields(err),
					});
				}
			}
		}

		return {
			skillPaths,
			promptPaths,
			themePaths,
			hookPaths,
			...(skillAllowList === undefined ? {} : { skillAllowList }),
		};
	}

	/** Awaits every `provider_login_start` handler in order; a failing handler is reported and the login goes on. */
	async emitProviderLoginStart(event: ProviderLoginStartEvent): Promise<void> {
		for (const { path, handler } of flattenHandlers(this.extensions, event.type)) {
			try {
				await handler(event, this.createContext(path));
			} catch (err) {
				this.reportHandlerFailure(path, event.type, err);
			}
		}
	}

	/**
	 * Emit input event. Transforms chain, "handled" short-circuits. `attribution` defaults to what `source` alone
	 * implies (RPC input from a connection whose role is unknown is an agent's); the session passes the one it decides.
	 */
	async emitInput(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
		inputId = "input",
		attribution: InputAttribution = inputAttributionOf({ origin: inputOriginOf(source), source }),
		/** Dispatch only to these extensions (a hand running a hosted loop's user hooks, S33); absent: all. */
		only?: (extensionPath: string) => boolean,
		/** The hop count of a thread call this input arrived as (K8); absent for any other input. */
		chainCount?: number,
	): Promise<InputEventResult> {
		let currentText = text;
		let currentImages = images;

		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, "input")) {
			if (only !== undefined && !only(ext.path)) continue;
			for (const handler of handlers) {
				try {
					const event: InputEvent = {
						type: "input",
						inputId,
						text: currentText,
						images: currentImages,
						source,
						attribution,
						streamingBehavior,
						...(chainCount === undefined ? {} : { chainCount }),
					};
					const result = (await handler(event, this.createContext(ext.path))) as InputEventResult | undefined;
					if (result?.action === "handled") return result;
					if (result?.action === "transform") {
						currentText = result.text;
						currentImages = result.images ?? currentImages;
					}
				} catch (err) {
					this.emitError({
						extensionPath: ext.path,
						event: "input",
						...extensionFailureFields(err),
					});
				}
			}
		}
		return currentText !== text || currentImages !== images
			? { action: "transform", text: currentText, images: currentImages }
			: { action: "continue" };
	}
}
