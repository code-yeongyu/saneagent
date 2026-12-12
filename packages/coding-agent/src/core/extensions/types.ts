/**
 * Extension system types.
 *
 * Extensions are TypeScript modules that can:
 * - Subscribe to agent lifecycle events
 * - Register LLM-callable tools
 * - Register commands, keyboard shortcuts, and CLI flags
 * - Interact with the user via UI primitives
 */

import type { PromptSizeReport } from "../prompt-size-report.ts";
import type { ToolMachine } from "../tools/machine.ts";
import type { InputOrigin } from "../input-origin.ts";
import type { LifecycleApi } from "../session-lifecycle-types.ts";
import type { UploadRedaction, UploadRedactionOptions } from "../share/upload-redaction.ts";
import type { ContextEvent } from "./context-event.ts";
import type { UserFacingErrorInfo } from "./user-facing-error.ts";
import type { ExtensionRpcHandleOptions, ExtensionRpcObserveScope, ExtensionRpcRequestHandler } from "./rpc-context.ts";

export type { ContextEvent } from "./context-event.ts";

import type {
	AgentMessage,
	AgentTool,
	AgentToolCallOutcome,
	AgentToolResult,
	AgentToolUpdateCallback,
	DeviceFiles,
	ThinkingLevel,
	ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import type {
	AnyModel,
	Api,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	AuthContext,
	AuthResult,
	ClassifierApi,
	ConstrainedSamplingConfig,
	Context,
	FreeformToolFormat,
	ImageApi,
	ImageContent,
	JsonValue,
	Message,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
	Provider,
	ProviderClassifier,
	ProviderHeaders,
	ProviderId,
	ProviderImages,
	RefreshModelsContext,
	SimpleStreamOptions,
	TextContent,
	ToolResultMessage,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai";
import type {
	AutocompleteItem,
	AutocompleteProvider,
	Component,
	EditorComponent,
	EditorTheme,
	ImageProtocol,
	KeyId,
	OverlayHandle,
	OverlayOptions,
	ProgramStatus,
	TUI,
} from "@earendil-works/pi-tui";
import type { Static, TSchema } from "typebox";
// A type-only namespace import, on purpose. The same type written inline as a `typeof` of an import expression reads as
// a dynamic import to the tool child's import-graph audit (test/suite/no-session-write-in-tool-child.test.ts), which
// then puts the engine barrel, and every session writer behind it, in the child's graph.
import type * as EngineNamespace from "../../index.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import type { BashResult } from "../bash-executor.ts";
import type { BrowserEngine } from "../browser-engine.ts";
import type { CompactionPreparation, CompactionResult } from "../compaction/index.ts";
import type { WarmAnchorSnapshot } from "../compaction/warm-anchor.ts";
import type { DynamicSystemPromptPart, PromptSurface } from "../dynamic-prompt/build.ts";
import type { EventBus } from "../event-bus.ts";
import type { ExecOptions, ExecResult } from "../exec.ts";
import type { ReadonlyFooterDataProvider } from "../footer-data-provider.ts";
import type { KeybindingsManager } from "../keybindings.ts";
import type { CustomMessage } from "../messages.ts";
import type { ModelChangeOrigin } from "../model-change-origin.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { InitialModelProvenance, ScopedModel } from "../model-resolver.ts";
import type {
	BranchSummaryEntry,
	CompactionEntry,
	ContextEditEntry,
	CustomEntry,
	ProjectedSessionEntry,
	ReadonlySessionManager,
	SessionEntry,
	SessionManager,
} from "../session-manager.ts";
import type { Settings } from "../settings-manager.ts";
import type { SlashCommandInfo } from "../slash-commands.ts";
import type { SourceInfo, SourceScope } from "../source-info.ts";
import type { AccountLimits } from "../subscription-limits/limit-store.ts";
import type { BuildSystemPromptOptions } from "../system-prompt.ts";
import type { ToolBarrierSpec, ToolWorkspaceEffect } from "../tool-barrier.ts";
import type { BashOperations } from "../tools/bash.ts";
import type { EditToolDetails } from "../tools/edit.ts";
import type {
	BashToolDetails,
	BashToolInput,
	EditToolInput,
	FindToolDetails,
	FindToolInput,
	GrepToolDetails,
	GrepToolInput,
	LsToolDetails,
	LsToolInput,
	PowerShellToolDetails,
	PowerShellToolInput,
	ReadToolDetails,
	ReadToolInput,
	WriteToolInput,
} from "../tools/index.ts";
import type { ReadClassifier } from "../tools/read-classifiers.ts";
import type { ModelRoute, ModelRouteRequest, VirtualModelDefinition } from "../virtual-models.ts";
import type { McpServerDeclaration } from "./builtin/mcp/config-schema.ts";
import type { RpcRemoteSource } from "./builtin/terminal/rpc-remote-source.ts";
import type { McpServerRegistry } from "./mcp-server-registry.ts";
import type { ReportedToolResult, ReportedToolResultOutcome } from "./reported-tool-result.ts";
import type { PermissionPresetName } from "./builtin/permission-system/types.ts";
import type { EvalHandleHost } from "./eval-handle-host.ts";
import type { ExtensionKernelTools } from "./kernel-tools-context.ts";
import type {
	ExternalMessageAdmittedEvent,
	SessionControlActions,
	SessionControlWakeEvent,
} from "./session-control-types.ts";
import type { SessionDialogApi } from "./session-dialog-api.ts";
import type { UserActivityKind } from "./user-activity.ts";
import type { RunBackgroundJob } from "../run-background-jobs.ts";
import type {
	SecretFillRequest,
	SecretFillResolution,
	SecretResolverRegistration,
	SecretResolvers,
} from "../secret-fill/resolvers.ts";
import type { FilledSecretScrub } from "../secret-fill/scrub.ts";
export type {
	SecretFillRequest,
	SecretFillResolution,
	SecretResolutionCode,
	SecretResolverAnswer,
	SecretResolverCode,
	SecretResolverRegistration,
	SecretResolverRequest,
} from "../secret-fill/resolvers.ts";
import type { InstructionScope } from "../instruction-scope.ts";

export type { ExecOptions, ExecResult } from "../exec.ts";
export type { AppKeybinding, KeybindingsManager } from "../keybindings.ts";
export type { BuildSystemPromptOptions, NormalizedBuildSystemPromptOptions } from "../system-prompt.ts";
export * from "./session-control-types.ts";
export type { AgentToolResult, AgentToolUpdateCallback, ProgramStatus, ToolExecutionMode };

export type ServiceTier = "auto" | "flex" | "priority" | "ultrafast";
// biome-ignore format: keep literal union alias consistent with nearby ServiceTier style.
export type CompactionReason = "manual" | "threshold" | "overflow" | "pre_prompt" | "branch" | "extension";
export type CompactionRejectionCause =
	| "cancelled-by-extension"
	| "external-owner"
	| "would-overflow"
	| "circuit-breaker"
	| "per-turn-cap"
	| "stale-revision"
	// The summary request failed on a transient provider error after its bounded retries;
	// it says nothing about the context, so the session does not latch admission on it and a
	// later attempt can retry compaction.
	| "transient-failure";

// ============================================================================
// UI Context
// ============================================================================

/** Options for extension UI dialogs. */
export interface ExtensionUIDialogOptions {
	/** Private local dialog: emits no generic blocked event or pending marker. Not an RPC field. */
	ephemeral?: boolean;
	/** AbortSignal to programmatically dismiss the dialog. */
	signal?: AbortSignal;
	/** Timeout in milliseconds. Dialog auto-dismisses with live countdown display. */
	timeout?: number;
	/** The tool call this dialog is about (a permission request), sent to RPC clients as is. */
	toolCallId?: string;
	/** Set with `toolCallId` when another tool (for example a codemode script) issued that call. */
	parentToolCallId?: string;
	/** A permission prompt's request as fields, sent to RPC clients as is so they never parse the title. */
	permissionRequest?: PermissionPromptRequest;
	/**
	 * `session`: address the dialog to every client attached to the session instead of the connection whose command
	 * is running, so a prompt raised after that command returned still reaches someone who can answer. RPC field.
	 */
	audience?: "session";
}

/** What a permission prompt asks, as fields (senpi#2710). The prompt's title says the same in prose. */
export interface PermissionPromptRequest {
	/** The permission asked for: `read`, `edit`, `bash`, `eval`, `external_directory`, or a tool's own name. */
	permission: string;
	/** The patterns this call needs; "Allow once" approves exactly these. */
	patterns: string[];
	/** The patterns "Allow always" approves. */
	always: string[];
	/** A wider "always" option the prompt offers: its option label and the patterns it approves. */
	widerAlways?: { label: string; patterns: string[] };
	/** What the call acts on; `values` is empty when the call did not say. */
	target: {
		kind: "file" | "path" | "pattern" | "command" | "query" | "directory" | "tool";
		values: string[];
	};
	/** `bash`: the description the call gave its command. */
	description?: string;
	/** `external_directory`: the paths as the call spelled them, before resolving. */
	requestedPaths?: string[];
	/** The command or code the call runs (`bash`, `eval`). */
	preview?: { language: string; text: string };
	/** The session's other requests pending when this prompt was raised; a "Deny" refuses them too. */
	pendingRejectCount: number;
}

/** A guarded private single-line input; callers on older hosts must check capabilities first. */
export interface ExtensionUIInputOptions extends ExtensionUIDialogOptions {
	secret?: boolean;
}

/** Placement for extension widgets. */
export type WidgetPlacement = "aboveEditor" | "belowEditor";

/**
 * A choice offered next to a string-array widget. `command` is ordinary slash-command text: the TUI shows it
 * next to the label for the user to type, and an RPC client that renders a button sends it as a normal prompt,
 * so every host runs the same command handler.
 */
export interface ExtensionWidgetAction {
	label: string;
	command: string;
}

/** Options for extension widgets. */
export interface ExtensionWidgetOptions {
	/** Where the widget is rendered. Defaults to "aboveEditor". */
	placement?: WidgetPlacement;
	/** Choices shown with a string-array widget (ignored for component factories). */
	actions?: readonly ExtensionWidgetAction[];
}

/** Raw terminal input listener for extensions. */
export type TerminalInputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;

/** Working indicator configuration for the interactive streaming loader. */
export interface WorkingIndicatorOptions {
	/** Animation frames. Use an empty array to hide the indicator entirely. Custom frames are rendered verbatim. */
	frames?: string[];
	/** Frame interval in milliseconds for animated indicators. */
	intervalMs?: number;
}

/** Wrap the current autocomplete provider with additional behavior. */
export type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider;
export type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

/** Canonical multi-question prompt shown through ExtensionUIContext.question. */
export interface QuestionRequest {
	requestId: string;
	questions: Array<{
		id: string;
		header: string;
		question: string;
		options: Array<{ label: string; description?: string }>;
		multiSelect: boolean;
	}>;
	waitForAnswer: boolean;
	timeoutMs: number;
	/** The question gates an action: a missing answer means the action is not taken (senpi#2949). */
	required?: boolean;
}

/**
 * Why a question was cancelled. Only a cancel the user chose (`user`) or a failing question UI
 * (`ui_failure`) shows the model the answers given before it; the lifecycle cancels stay silent.
 */
export type QuestionCancelOrigin = "user" | "ui_failure" | "turn_abort" | "session_closed" | "ask_user_disabled";

/** Outcome of ExtensionUIContext.question. */
export interface QuestionResponse {
	status: "answered" | "comment-submitted" | "timed_out" | "cancelled" | "orphaned-after-restart" | "unavailable";
	/**
	 * Answering surface; omitted when the question ended without an answer. `typed_message`: a regular
	 * message the user submitted while the blocking question waited became its answer (senpi#3774).
	 */
	resolvedBy?: "local_ui" | "rpc_connection" | "control_endpoint" | "typed_message";
	answers: Record<string, { selected: string[]; text?: string }>;
	comment?: string;
	unanswered: string[];
	autoResolvedAfterMs?: number;
	/** Why a `cancelled` question ended; a UI omits it for every cancel the user did not choose. */
	cancelOrigin?: QuestionCancelOrigin;
}

/**
 * UI context for extensions to request interactive UI.
 * Each mode (interactive, RPC, print) provides its own implementation.
 */
export interface ExtensionUIContext {
	/** Implements private collection and typed refusal; a presenter is checked at call time. */
	readonly capabilities?: {
		readonly secretInput?: true;
		/** The client shows a completed `show_html_page` call to its reader inline (`inline_html`, senpi#6346). */
		readonly inlineHtml?: true;
		/**
		 * senpi#7572: `"absent"` while the run asked for a designated answerer and none is connected, so a prompt raised
		 * now would wait for nobody; read it at ask time. Absent or `"present"` otherwise.
		 */
		readonly answerer?: "present" | "absent";
	};
	/** Show a selector and return the user's choice. */
	select(title: string, options: string[], opts?: ExtensionUIDialogOptions): Promise<string | undefined>;

	/** Show a confirmation dialog. */
	confirm(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;

	/** Show a text input dialog. */
	input(title: string, placeholder?: string, opts?: ExtensionUIInputOptions): Promise<string | undefined>;

	/**
	 * Show a multi-question prompt and resolve with the user's answers, comment, cancel, or timeout.
	 * Optional so hand-built contexts and modes that do not implement it remain valid.
	 */
	question?(
		request: QuestionRequest,
		opts?: ExtensionUIDialogOptions & {
			onProgress?: (draft: { answers?: QuestionResponse["answers"]; comment?: string }) => void;
			/**
			 * How the answer reaches the model. A "user-message" answer is reported as a person's input when it
			 * is delivered, so a UI adapter must not report it again.
			 */
			deliver?: "tool-result" | "user-message";
		},
	): Promise<QuestionResponse>;

	/** Show a notification to the user. */
	notify(message: string, type?: "info" | "warning" | "error"): void;

	/** Listen to raw terminal input (interactive mode only). Returns an unsubscribe function. */
	onTerminalInput(handler: TerminalInputHandler): () => void;

	/** Handle otherwise-unclaimed Escape at the idle TUI editor. Return true to consume it. */
	onIdleEscape?(handler: () => boolean): () => void;

	/** Set status text in the footer/status bar. Pass undefined to clear. */
	setStatus(key: string, text: string | undefined): void;

	/**
	 * Report the USD the subagent tree under this session has spent (every child, nested child and
	 * background child, each counted once). The footer shows it after the session's own cost, as
	 * `$0.380 (+1.270)`. Pass undefined to clear; a negative or non-finite figure clears it too.
	 * Optional so UI contexts written before it keep compiling; call it as `ctx.ui.setSubagentCost?.(x)`.
	 */
	setSubagentCost?(costUsd: number | undefined): void;

	/** Set the working/loading message shown during streaming. Call with no argument to restore default. */
	setWorkingMessage(message?: string): void;

	/** Show or hide the built-in interactive working loader row during streaming. */
	setWorkingVisible(visible: boolean): void;

	/**
	 * Configure the interactive working indicator shown during streaming.
	 *
	 * - Omit the argument to restore the default animated spinner.
	 * - Use `frames: ["●"]` for a static indicator.
	 * - Use `frames: []` to hide the indicator entirely.
	 * - Custom frames are rendered as provided, so extensions must add their own colors.
	 */
	setWorkingIndicator(options?: WorkingIndicatorOptions): void;

	/** Set the label shown for hidden thinking blocks. Call with no argument to restore default. */
	setHiddenThinkingLabel(label?: string): void;

	/** Set a widget to display above or below the editor. Accepts string array or component factory. */
	setWidget(key: string, content: string[] | undefined, options?: ExtensionWidgetOptions): void;
	setWidget(
		key: string,
		content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined,
		options?: ExtensionWidgetOptions,
	): void;

	/** Set a custom footer component, or undefined to restore the built-in footer.
	 *
	 * The factory receives a FooterDataProvider for data not otherwise accessible:
	 * git branch and extension statuses from setStatus(). Context usage is on
	 * ctx.getContextUsage(), token stats on ctx.sessionManager.getEntries(), model info on ctx.model.
	 */
	setFooter(
		factory:
			| ((tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose?(): void })
			| undefined,
	): void;

	/** Set a custom header component (shown at startup, above chat), or undefined to restore the built-in header. */
	setHeader(factory: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined): void;

	/** Set the terminal window/tab title. */
	setTitle(title: string): void;

	/** Report the program's state to the terminal (OSC 7501 Program Status); `undefined` clears it. */
	setProgramStatus(status: ProgramStatus | undefined): void;

	/** Show a custom component with keyboard focus. */
	custom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: {
			overlay?: boolean;
			/** Overlay positioning/sizing options. Can be static or a function for dynamic updates. */
			overlayOptions?: OverlayOptions | (() => OverlayOptions);
			/** Called with the overlay handle after the overlay is shown. Use to control visibility. */
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<T>;

	/** Paste text into the editor, triggering paste handling (collapse for large content). */
	pasteToEditor(text: string): void;

	/** Set the text in the core input editor. */
	setEditorText(text: string): void;

	/** Get the current text from the core input editor. */
	getEditorText(): string;

	/** Show a multi-line editor for text editing. */
	editor(title: string, prefill?: string, opts?: ExtensionUIDialogOptions): Promise<string | undefined>;

	/** Stack additional autocomplete behavior on top of the built-in provider. */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void;

	/**
	 * Set a custom editor component via factory function.
	 * Pass undefined to restore the default editor.
	 *
	 * The factory receives:
	 * - `theme`: EditorTheme for styling borders and autocomplete
	 * - `keybindings`: KeybindingsManager for app-level keybindings
	 *
	 * For full app keybinding support (escape, ctrl+d, model switching, etc.),
	 * extend `CustomEditor` from `@earendil-works/pi-coding-agent` and call
	 * `super.handleInput(data)` for keys you don't handle.
	 *
	 * @example
	 * ```ts
	 * import { CustomEditor } from "@earendil-works/pi-coding-agent";
	 *
	 * class VimEditor extends CustomEditor {
	 *   private mode: "normal" | "insert" = "insert";
	 *
	 *   handleInput(data: string): void {
	 *     if (this.mode === "normal") {
	 *       // Handle vim normal mode keys...
	 *       if (data === "i") { this.mode = "insert"; return; }
	 *     }
	 *     super.handleInput(data);  // App keybindings + text editing
	 *   }
	 * }
	 *
	 * ctx.ui.setEditorComponent((tui, theme, keybindings) =>
	 *   new VimEditor(tui, theme, keybindings)
	 * );
	 * ```
	 */
	setEditorComponent(factory: EditorFactory | undefined): void;

	/** Get the currently configured custom editor factory, or undefined when using the default editor. */
	getEditorComponent(): EditorFactory | undefined;

	/** Get the current theme for styling. */
	readonly theme: Theme;

	/** Get all available themes with their names and file paths. */
	getAllThemes(): { name: string; path: string | undefined }[];

	/** Load a theme by name without switching to it. Returns undefined if not found. */
	getTheme(name: string): Theme | undefined;

	/** Set the current theme by name or Theme object. */
	setTheme(theme: string | Theme): { success: boolean; error?: string };

	/** Get current tool output expansion state. */
	getToolsExpanded(): boolean;

	/** Set tool output expansion state. */
	setToolsExpanded(expanded: boolean): void;
}

// ============================================================================
// Extension Context
// ============================================================================

export interface RetryFallbackSettings {
	modelFallback: boolean;
	chains: Readonly<Record<string, readonly string[]>>;
	/** `turn` (default): a fallback ends with its turn. `cooldown-expiry` / `never` opt into staying (senpi#7989). */
	revertPolicy: "turn" | "cooldown-expiry" | "never";
}

export interface RetryFallbackStatus {
	active: boolean;
	currentModel?: string;
	originalSelector?: string;
	pinned: boolean;
}

/** Narrow session-owned settings access for extensions that manage retry fallback. */
export interface ExtensionSessionSettings {
	getRetryFallbackSettings(): RetryFallbackSettings;
	setFallbackChain(key: string, entries: readonly string[]): Promise<void>;
	removeFallbackChain(key: string): Promise<void>;
	setModelFallbackEnabled(enabled: boolean): Promise<void>;
	setFallbackRevertPolicy(policy: "turn" | "cooldown-expiry" | "never"): Promise<void>;
	reload(): Promise<void>;
	getFallbackStatus(): RetryFallbackStatus | undefined;
}

export interface ContextUsage {
	/** Estimated context tokens, or null if unknown (e.g. right after compaction, before next LLM response). */
	tokens: number | null;
	contextWindow: number;
	/** Context usage as percentage of context window, or null if tokens is unknown. */
	percent: number | null;
}

export interface CompactOptions {
	customInstructions?: string;
	onComplete?: (result: CompactionResult) => void;
	onError?: (error: Error) => void;
}

export interface ApplyCompactionOptions {
	reason: CompactionReason;
	expectedRevision?: number;
	/**
	 * Content anchor for a warm summary: the compaction applies while this snapshot
	 * still describes an unrewritten summarized prefix, so idle-time appends after
	 * the cut no longer discard the summary the way the revision counter does.
	 */
	expectedWarmAnchor?: WarmAnchorSnapshot;
	/** The feedback operation that owns this apply, when one was begun. */
	signal?: AbortSignal;
}

export type ApplyCompactionResult = { applied: true; reason: "ok" } | { applied: false; reason: "stale" | "rejected" };

export interface BeginCompactionOptions {
	reason: CompactionReason;
}

export interface UpdateCompactionOptions {
	reason: CompactionReason;
	signal?: AbortSignal;
	delta?: string;
	text?: string;
}

export interface EndCompactionOptions {
	reason: CompactionReason;
	signal?: AbortSignal;
	aborted?: boolean;
	errorMessage?: string;
}

/** Filesystem operation classes enforced by extension-registered policies. */
export type FilesystemOperation = "read" | "enumerate" | "write";

/** Canonical target presented to a filesystem policy immediately before tool I/O. */
export interface FilesystemPolicyRequest {
	operation: FilesystemOperation;
	canonicalPath: string;
	toolName: string;
}

/** A filesystem policy must explicitly allow or deny each request. */
export type FilesystemPolicyDecision = { allow: true } | { allow: false; reason: string };

/**
 * Extension-owned filesystem access policy for Senpi's built-in file tools.
 *
 * `deniedRoots` is metadata for future inherited process sandbox support. The
 * built-in file tools enforce `check`; they do not interpret the metadata.
 *
 * `excludesEntry` prunes a walk below a root `check` allowed: `find`, `ls` and `grep` ask it for every entry they
 * would return (its canonical path), before counting anything from it, and leave out the entries it excludes. It
 * is synchronous, and one that throws excludes the entry. `prunesBelow` tells a walk whether anything below its
 * root could be excluded, so a walk that cannot meet a pruned entry pays nothing for the filter; absent or throwing
 * counts as true.
 */
export interface FilesystemPolicy {
	check(request: Readonly<FilesystemPolicyRequest>): FilesystemPolicyDecision | Promise<FilesystemPolicyDecision>;
	excludesEntry?: (canonicalPath: string, toolName: string) => boolean;
	prunesBelow?: (canonicalRoot: string, toolName: string) => boolean;
	deniedRoots?: readonly string[];
}

/** What `registerFilesystemPolicy` answers: whether the built-in tools will consult the policy. */
export type FilesystemPolicyRegistration =
	| { readonly applied: true; readonly entryPruning: true }
	| { readonly applied: false; readonly reason: string };

/** Composed deny-wins checker used by built-in tool executors. */
export type FilesystemPolicyChecker = ((
	request: Readonly<FilesystemPolicyRequest>,
) => Promise<FilesystemPolicyDecision>) & {
	/** The entry filter for a walk below `canonicalRoot`, or undefined when no policy prunes anything there. */
	readonly entryExclusionBelow?: (
		canonicalRoot: string,
		toolName: string,
	) => ((canonicalPath: string, toolName: string) => boolean) | undefined;
};

/**
 * Context passed to extension event handlers.
 */
export type ExtensionMode = "tui" | "rpc" | "json" | "print";

export interface ExtensionContext {
	/**
	 * Runs the child module registered as `id` with `args` and resolves its export's return value: on the session's
	 * tool child under `--tool-runtime child` (spawned on demand, never falling back in-process), in this process under
	 * `in-process`. A module that cannot be loaded fails `offload_module_unavailable` in both. Optional for
	 * compatibility with contexts built outside a session runner; every runner-built context has it.
	 */
	readonly offload?: (id: string, args: unknown, options?: OffloadOptions) => Promise<unknown>;
	/** UI methods for user interaction */
	ui: ExtensionUIContext;
	/** Current run mode. Use "tui" to guard terminal-only UI such as custom components. */
	mode: ExtensionMode;
	/** Whether dialog-capable UI is available (true in TUI and RPC modes) */
	hasUI: boolean;
	/** Current working directory */
	cwd: string;
	/** Agent state directory (settings, logs, sessions) resolved for this session. */
	agentDir: string;
	/**
	 * Where instruction files may come from (omo#15455): `contextFiles.agentDirOnly` / `contextFiles.stopAt`
	 * from the environment and the user's own settings. Every builtin that reads instruction files from disk
	 * applies it; absent where no session backs the runner, which means the default (every walk to the root).
	 */
	readonly instructionScope?: InstructionScope;
	/** Resolved paths of loaded extensions, including synthetic builtin/inline identifiers. */
	readonly loadedExtensionPaths?: readonly string[];
	/** Session manager (read-only) */
	sessionManager: ReadonlySessionManager;
	/** Absolute goal-store path for this session; reading it does not create the file. */
	readonly goalStoreFile?: string;
	/** Browser engine the opener chose for THIS session (`open_session.browserEngine`); absent when it chose none. */
	readonly browserEngine?: BrowserEngine;
	/** Caller env the opener gave THIS session (`open_session.env`, senpi#4381); absent when it gave none. */
	readonly sessionEnv?: Readonly<Record<string, string>>;
	/**
	 * Facts about the session this context belongs to. `grants` is the session's policy (`open_session.persona.grants`,
	 * senpi#7944): `undefined` is unrestricted; a set holds exactly the grants the opener gave, verbatim. The engine
	 * enforces `context.files`, `skills`, `prompt_templates` and `extensions.prompt`; an extension enforces its own
	 * (`grants === undefined || grants.has("memory.read")`). Optional for contexts built outside a runner; every
	 * runner-built context has it.
	 */
	readonly session?: ExtensionSessionFacts;
	/**
	 * Whether telemetry attributed to THIS session may be collected or delivered now (senpi#7446): the host permits it
	 * AND every caller of the session granted it. It changes while the session runs, so read it when an event is
	 * collected and again before a buffered event is delivered. Optional for contexts built outside a runner, and
	 * `false` on a runner that has no session.
	 */
	readonly telemetryPermitted?: boolean;
	/**
	 * The files of the device this session's tools run on (senpi#5839): the local filesystem on a fused session and on a
	 * hand, the hand's file channel on the loop side of a split session. Data that must stay on the device goes through
	 * it. Optional for contexts built outside a runner; every runner-built context has it.
	 */
	readonly deviceFiles?: DeviceFiles;
	/** Model registry for API key resolution */
	modelRegistry: ModelRegistry;
	/** Current model (may be undefined) */
	model: Model<any> | undefined;
	/** Current service tier for the active model (from -fast suffix or scoped model config) */
	serviceTier: ServiceTier | undefined;
	/**
	 * The tier the session's requests carry right now: `serviceTier`, promoted to `"priority"`
	 * while session fast mode is on. Hosts that spawn delegated sessions read this to inherit the
	 * parent's effective execution tier. Optional so hand-built contexts stay valid; readers fall
	 * back to `serviceTier`.
	 */
	effectiveServiceTier?: ServiceTier | undefined;
	/** Models scoped to this session. Empty when all available models are usable. */
	scopedModels: readonly ScopedModel[];
	/** Current thinking level, when provided by the session runtime. */
	thinkingLevel?: ThinkingLevel;
	/** Whether the agent is idle (not streaming) */
	isIdle(): boolean;
	/** Whether automatic turns are held until real input or an explicit Resume. */
	engineTurnsHeld?(): boolean;
	/** Note a source-owned wake without rendering or charging its continuation. */
	noteHeldWake?(source: string): void;
	/** This session's hold records and its pause sequence (senpi#3811). */
	getPauseState?(): { pauseSeq: number; holds: SessionHoldRecord[] };
	/** Hold wakes tagged `details.runRef` for this run until the user resumes (senpi#3811). */
	fenceRun?(runRef: { kind: "dag" | "task" | "workpool" | "team"; id: string }): void;
	/** Drop this run's fence once the run is journaled cancelled; a run with no fence is a no-op (senpi#3811). */
	releaseRunFence?(runRef: { kind: "dag" | "task" | "workpool" | "team"; id: string }): void;
	/**
	 * Record a background job the running turn started, so `interrupt { background: "stop" }` on that turn stops it.
	 * Outside a turn nothing is recorded. The returned release drops the job once it ended on its own.
	 */
	registerRunBackgroundJob?(job: RunBackgroundJob): () => void;
	/**
	 * Stop everything the session owns for good (oh-my-openagent#14390): emits `session_stop` to every extension and
	 * returns each owner's report. Safe to call with nothing armed.
	 */
	stopSession?(requestedBy: SessionStopEvent["requestedBy"]): Promise<SessionStopReport>;
	/** Whether project-local trust is active for this context, from the session's cached decision. */
	isProjectTrusted(): boolean;
	/**
	 * The session's trust decision read fresh, so a trust withdrawn mid-turn is seen at once. Every action project trust
	 * gates (a hook dispatch, an MCP connect, a project config load) awaits it before acting. Optional for contexts built
	 * outside a session runner; every runner-built context has it.
	 */
	refreshProjectTrust?(): Promise<boolean>;
	/** The current abort signal, or undefined when the agent is not streaming. */
	signal: AbortSignal | undefined;
	/**
	 * Invocation-scoped notification that steering is queued. Never a cancellation signal.
	 * Available during tool execution; follow-up messages do not trigger it.
	 */
	readonly steeringSignal?: AbortSignal;
	/**
	 * Transient parent JS kernel-tool capability. Present only while a supported
	 * JavaScript eval owns the host-tool context; absent on older runtimes.
	 */
	readonly kernelTools?: ExtensionKernelTools;
	/**
	 * Session-scoped host capability behind the in-cell `wait()` / `handle()` helpers: watch, send to,
	 * cancel and read host-owned work (agent runs, workpools) fenced by owner, id and run epoch.
	 * Provided by the task owner through `pi.provideEvalHandleHost`; absent on runtimes without a provider.
	 */
	readonly evalHandleHost?: EvalHandleHost;
	/**
	 * Resolve a secret reference for a browser fill through the session's registered resolvers (senpi#7945). The
	 * value is added to the session scrub before this returns. Meant for the eval kernel's fill bridge only: the value
	 * must go to the browser field, never into a tool result.
	 */
	readonly resolveSecretForFill?: (request: SecretFillRequest, signal?: AbortSignal) => Promise<SecretFillResolution>;
	/** Abort the current agent operation */
	abort(source?: "user" | "system"): void;
	/** Whether there are queued messages waiting */
	hasPendingMessages(): boolean;
	/**
	 * Whether a person's input is waiting in the queue (a TUI submit, an RPC client prompt/steer/follow_up, or an
	 * answered question), decided from the entries queued now. Extension and engine sends are never a person's.
	 */
	hasQueuedPersonInput?(): boolean;
	/**
	 * Request a full session reload when the host provides a reload action.
	 * Interactive hosts may resolve without reloading while streaming or compacting, so
	 * resolution alone does not confirm that a reload occurred.
	 */
	requestReload?(): Promise<void>;
	/** Whether session compaction or branch summarization is currently running. */
	isCompacting?(): boolean;
	/**
	 * Ask extensions whether a full session reload may proceed (the cancellable
	 * `session_before_reload` gate) WITHOUT starting a reload. Hosts with a
	 * reload veto gate expose this so watchers can defer quietly instead of
	 * triggering a reload that would be blocked and re-warned on every retry.
	 */
	checkReloadVeto?(): Promise<ReloadVetoDecision>;
	/** Gracefully shutdown pi and exit. Available in all contexts. */
	shutdown(): void;
	/** Get current context usage for the active model. */
	getContextUsage(): ContextUsage | undefined;
	/** Get resolved compaction settings from global/project/user overrides. */
	getCompactionSettings(): CompactionPreparation["settings"];
	/** Session-selected usable summarization model; throws when every authenticated account is spent. */
	getCompactionModel?(): Model<Api> | undefined;
	/**
	 * Longest a tool may block in the foreground before the active model's prompt
	 * cache expires, or `undefined` when no cache-derived budget applies. Reads the
	 * LIVE current model, so callers must not snapshot the value.
	 */
	getPromptCacheSafeWaitSeconds?(): number | undefined;
	/** Maximum Goal monitor continuation backstop configured for prompt-cache waits. */
	getPromptCacheGoalBackstopMaxSeconds?(): number;
	/** Subscribe to host-authenticated activity; extensions cannot publish it. */
	onUserActivity?(listener: (kind: UserActivityKind) => void): () => void;
	/** Resolved opt-in prompt-cache keep-alive policy. */
	getPromptCacheKeepAliveSettings?(): {
		enabled: boolean;
		maxRequestsPerSession: number;
		maxCostUsdPerSession: number;
		marginSeconds: number;
	};
	/** Get resolved look-at settings from global/project/user overrides. */
	getLookAtSettings(): { enabled: boolean; models: string[] | undefined };
	/** Get resolved ask-user settings from global/project overrides and --no-ask-user. */
	getAskUserSettings?(): { enabled: boolean; timeoutMinutes: number };
	/**
	 * Run `publish` once every `session_start` handler of the current dispatch has returned, in admission order;
	 * outside a `session_start` dispatch it runs now. Recovered work published here cannot be answered while a
	 * later startup handler is still preparing the session. Skipped when the session was replaced, reloaded or
	 * disposed before dispatch ended; a returned promise's rejection is reported as an extension error.
	 */
	afterSessionStart?(publish: () => void | Promise<void>): void;
	/** Get resolved image settings from global/project/user overrides. */
	getImageSettings(): { autoResize: boolean; blockImages: boolean };
	/** Manage retry fallback through the SettingsManager owned by this session. */
	sessionSettings: ExtensionSessionSettings;
	/** Trigger compaction without awaiting completion. */
	compact(options?: CompactOptions): void;
	/**
	 * Prepare a request-local provider context through the normal extension
	 * boundary. Persisted session messages are never modified. Server search is
	 * disabled for these auxiliary requests unless preserving a keepalive prefix.
	 */
	prepareProviderRequest?(
		messages: AgentMessage[],
		options?: { allowServerSearch?: boolean },
	): Promise<ProviderRequestPreparation>;
	/**
	 * The provider request prefix the next user turn will send, with an empty conversation:
	 * the system prompt composed through a `before_agent_start` preview pass, the session's
	 * tools in request order, and the request options (auth, reasoning, service tier, payload
	 * hooks) resolved the way the turn resolves them.
	 *
	 * The preview pass invokes only handlers registered with `{ previewSafe: true }`, so the
	 * result is `skipped` when any `before_agent_start` handler is not preview-safe, when no
	 * model is selected, and when `signal` aborts or a user prompt starts composing its turn
	 * before the prefix is built.
	 */
	getPromptCachePrefixRequest?(options?: PromptCachePrefixRequestOptions): Promise<PromptCachePrefixResult>;
	/** Start user-visible compaction feedback before an extension has a precomputed summary to apply. */
	beginCompaction?(options: BeginCompactionOptions): AbortSignal | undefined;
	/** Stream user-visible compaction content while an extension-generated summary is available. */
	updateCompaction?(options: UpdateCompactionOptions): void;
	/** End user-visible compaction feedback when no compaction entry was applied. */
	endCompaction?(options: EndCompactionOptions): void;
	/** Get the current monotonic revision for context-affecting message mutations. */
	getMessageRevision(): number;
	/** Apply a precomputed compaction result if the optional expected revision is still current. */
	applyCompaction(precomputed: CompactionResult, options: ApplyCompactionOptions): Promise<ApplyCompactionResult>;
	/** Get the current effective system prompt. */
	getSystemPrompt(): string;
	/**
	 * The leading part of `getSystemPrompt()` the session's own requests cache separately (senpi#4447).
	 * A request built from `getSystemPrompt()` passes it as `Context.systemPromptStablePrefix` so its system
	 * blocks and cache breakpoint match the turn's. Undefined when every addition was stable. Optional on the
	 * base context for compatibility with hand-built contexts; the senpi runner always binds it.
	 */
	getSystemPromptStablePrefix?(): string | undefined;
	/**
	 * Get the current base system-prompt construction options, including any
	 * user overrides (`customPrompt` from --system-prompt, `appendSystemPrompt`
	 * from --append-system-prompt). Optional on the base context for
	 * compatibility with hand-built contexts; the senpi runner always binds it,
	 * and it stays required on ExtensionCommandContext.
	 */
	getSystemPromptOptions?(): BuildSystemPromptOptions;
	/** Get hook source paths currently visible to the builtin hooks extension. */
	getLoadedHookSources?(): LoadedHookSources;
	/** Get extension-declared MCP servers aggregated across all extensions (first-wins). */
	getRegisteredMcpServers?(): readonly RegisteredMcpServerDeclaration[];
	/**
	 * Whether a loaded extension handles `mcp_servers_change` and therefore connects the registered
	 * servers itself. The built-in MCP gateway then leaves them alone, so no server is connected twice.
	 */
	extensionConnectsMcpServers?(): boolean;
	/**
	 * Report what the currently running tool_call/tool_result handler is doing.
	 * Updates the live "Running PreToolUse/PostToolUse hook" status row in the TUI.
	 * Only available on the context passed to tool_call/tool_result handlers; calls
	 * after the handler finished are ignored.
	 */
	updateToolHookStatus?(statusMessage: string): void;
}

/**
 * The members of {@link ExtensionContext} a runtime serves without a session (senpi#5223). A context from an
 * `ExtensionRunner` built without a session manager has no `sessionManager` or `goalStoreFile`, and every other
 * member outside this set throws a "loop-side and not bound" error.
 */
export type ExtensionRuntimeContext = Pick<
	ExtensionContext,
	| "offload"
	| "ui"
	| "mode"
	| "hasUI"
	| "cwd"
	| "agentDir"
	| "loadedExtensionPaths"
	| "modelRegistry"
	| "isProjectTrusted"
	| "refreshProjectTrust"
	| "kernelTools"
	| "evalHandleHost"
	| "resolveSecretForFill"
	| "shutdown"
	| "getLookAtSettings"
	| "getAskUserSettings"
	| "getImageSettings"
	| "getRegisteredMcpServers"
	| "extensionConnectsMcpServers"
	| "signal"
>;

/** Provider request prefix of the next user turn (see `ExtensionContext.getPromptCachePrefixRequest`). */
export interface PromptCachePrefixRequest {
	readonly model: Model<Api>;
	readonly context: Context;
	readonly options: SimpleStreamOptions;
	/** Sizes of the exact preview composition; never includes prompt or tool content. */
	readonly sizeReport?: PromptSizeReport;
}

export interface PromptCachePrefixRequestOptions {
	/** Inspect composition without resolving credentials (which may refresh over the network). */
	readonly sizesOnly?: boolean;
	/** Aborting stops the preview pass before its next handler and resolves the build as `skipped`. */
	readonly signal?: AbortSignal;
}

/** Outcome of `ExtensionContext.getPromptCachePrefixRequest`. */
export type PromptCachePrefixResult =
	| { readonly status: "ready"; readonly request: PromptCachePrefixRequest }
	| { readonly status: "skipped"; readonly reason: string };

/** Request-local transformations shared by normal and compaction provider calls. */
export interface ProviderRequestPreparation {
	messages: AgentMessage[];
	/** `model` is the request's model, so a `before_provider_request` policy can judge an auxiliary call too. */
	transformPayload(payload: unknown, model?: Model<Api>): Promise<unknown>;
	transformHeaders(headers: ProviderHeaders): Promise<ProviderHeaders>;
}

export interface ExtensionTreeNavigationOptions {
	summarize?: boolean;
	customInstructions?: string;
	replaceInstructions?: boolean;
	label?: string;
	/** The caller's last observed leaf, not the selected message's entry ID. */
	expectedLeafId?: string;
}

/**
 * Context passed to tool `execute()` in a session: the extension context plus `executeTool()`
 * for running other tools through the same validation, hooks, and permission checks as
 * model-issued calls.
 *
 * A tool wrapped with `wrapToolDefinition()` without a context factory, such as a built-in tool
 * created with `createBashTool()` and run in a plain `Agent` or called directly, gets no context.
 */
export interface ExtensionToolContext extends ExtensionContext {
	/** Tools {@link executeTool} can call. */
	readonly tools: readonly AgentTool[];
	/**
	 * Run another tool. The call gets the id `<calling id>/<n>`, and the `tool_call`, `tool_result`,
	 * and `tool_execution_*` events carry `parentToolCallId`. It does not appear in the transcript;
	 * a bounded record of it is kept as `nestedCalls` on the calling tool's result message.
	 *
	 * Never rejects for tool failures: unknown tools, validation errors, blocked calls, and thrown
	 * errors come back as `isError: true`.
	 */
	executeTool(name: string, args: unknown, options?: ExecuteToolOptions): Promise<AgentToolCallOutcome>;
	/** The session API's execution semantics (including lazy activation and thrown errors), recorded on this
	 * invocation when the host owns its transcript. Absent on hosts without session-side attribution. */
	readonly executeSessionTool?: ExecuteToolHandler;
	/**
	 * Run the session's `tool_result` handlers for work this call already did outside the tool pipeline, for example
	 * a file a codemode cell wrote on its own. No tool runs and no `tool_call` handler is asked: nothing is left to
	 * gate. The event carries the id `<calling id>/reported-<n>` and `parentToolCallId`, like the result of a call
	 * made through {@link executeTool}; it emits no `tool_execution_*` event and leaves no `nestedCalls` record.
	 *
	 * Never rejects for a handler failure: a handler that throws, times out or is interrupted is listed in
	 * `failures` (and reported to the extension error listeners) while the remaining handlers still run.
	 */
	reportToolResult(report: ReportedToolResult): Promise<ReportedToolResultOutcome>;
	/**
	 * Whether the model issued this call, through the agent loop or a provider's exec channel (Cursor), so its result
	 * joins the transcript. On a hand (brain/hand split) a call the brain's agent loop dispatched counts too. False for a
	 * call made through {@link executeTool} or `pi.executeTool()`.
	 */
	readonly issuedByModel: boolean;
	/**
	 * The prompt surface of the session the call belongs to (`"terminal"`, `"app"`, `"chat"`), which says what that
	 * session's host does with a result. On a hand (brain/hand split) it is the brain session's, sent with the call.
	 * Absent when the runtime knows none.
	 */
	readonly promptSurface?: PromptSurface;
	/**
	 * Whether the client of the session the call belongs to shows a `show_html_page` result to its reader inline: its
	 * UI declared the `inline_html` capability (senpi#6346). The prompt surface never implies it. On a hand it is the
	 * brain session's, sent with the call. Absent when the runtime knows none.
	 */
	readonly inlineHtml?: boolean;
}

/**
 * Extended context for command handlers.
 * Includes session control methods only safe in user-initiated commands.
 */
export interface ExtensionCommandContext extends ExtensionContext {
	/** Get the current base system-prompt construction options. */
	getSystemPromptOptions(): BuildSystemPromptOptions;
	/** Wait for the agent to finish streaming */
	waitForIdle(): Promise<void>;

	/** Start a new session, optionally with initialization. */
	newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}): Promise<{ cancelled: boolean }>;

	/** Fork from a specific entry, creating a new session file. */
	fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean }>;

	/** Navigate by entry ID; the positional targetId form remains supported unchanged. */
	navigateTree(
		targetId: string | ({ entryId: string } & ExtensionTreeNavigationOptions),
		options?: ExtensionTreeNavigationOptions,
	): Promise<{ cancelled: boolean }>;

	/**
	 * Replace an assistant response with an edited copy: the leaf moves to the entry's parent and the
	 * copy (text only; tool calls and thinking are dropped) is appended as the new leaf. Pass the leaf
	 * you last observed as `expectedLeafId` to be refused instead of overwriting a moved session.
	 * Rejects with the same typed errors as `AgentSession.editAssistantMessage`.
	 */
	editAssistantMessage(
		entryId: string,
		text: string,
		options?: { summarize?: boolean; customInstructions?: string; expectedLeafId?: string },
	): Promise<{ cancelled: boolean; unchanged?: boolean; entryId?: string }>;

	/**
	 * Replace a user prompt with an edited copy, preserving attachments and the abandoned branch.
	 * Uses the same options as editAssistantMessage; starts no turn. Rejects with UserEditError
	 * (not-found, not-user, empty, stale-leaf) or SessionStreamingError, unchanged from core.
	 */
	editUserMessage(
		entryId: string,
		text: string,
		options?: { summarize?: boolean; customInstructions?: string; expectedLeafId?: string },
	): Promise<{ cancelled: boolean; unchanged?: boolean; entryId?: string }>;

	/** Switch to a different session file. */
	switchSession(
		sessionPath: string,
		options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean }>;

	/** Reload extensions, skills, prompts, themes, and context files. */
	reload(): Promise<void>;
}

/**
 * Fresh command-capable context bound to the replacement session after a session switch.
 *
 * This is passed to `withSession()` callbacks on `newSession()`, `fork()`, and `switchSession()`.
 */
export interface ReplacedSessionContext extends ExtensionCommandContext {
	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;

	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean; ahead?: boolean },
	): Promise<void>;
}

// ============================================================================
// Tool Types
// ============================================================================

/** Rendering options for tool results */
export interface ToolRenderResultOptions {
	/** Whether the result view is expanded */
	expanded: boolean;
	/** Whether this is a partial/streaming result */
	isPartial: boolean;
}

/** Context passed to tool renderers. */
export interface ToolRenderContext<TState = any, TArgs = any> {
	/** Current tool call arguments. Shared across call/result renders for the same tool call. */
	args: TArgs;
	/** Unique id for this tool execution. Stable across call/result renders for the same tool call. */
	toolCallId: string;
	/** Invalidate just this tool execution component for redraw. */
	invalidate: () => void;
	/** Previously returned component for this render slot, if any. */
	lastComponent: Component | undefined;
	/** Shared renderer state for this tool row. Initialized by tool-execution.ts. */
	state: TState;
	/** Working directory for this tool execution. */
	cwd: string;
	/** Whether the tool execution has started. */
	executionStarted: boolean;
	/** Whether the tool call arguments are complete. */
	argsComplete: boolean;
	/** Whether the tool result is partial/streaming. */
	isPartial: boolean;
	/** Whether the result view is expanded. */
	expanded: boolean;
	/** Whether inline images are currently shown in the TUI. */
	showImages: boolean;
	/** Image protocol supported by the current terminal, or null when images cannot render. */
	imageProtocol?: ImageProtocol;
	/** Whether the current result is an error. */
	isError: boolean;
	/**
	 * Whether a result (partial or final) already exists for this tool call. Lets a call renderer that draws
	 * self-contained framing yield to the result renderer instead of stacking a duplicate block.
	 */
	hasResult?: boolean;
	spinnerFrame?: number;
}

/**
 * How the model reaches a tool (fork vocabulary; upstream literals map onto it, see
 * {@link ToolExposureAlias} and {@link normalizeToolExposure}).
 *
 * - `direct`: declared to the model while active, and callable while active.
 * - `search`: registered but withheld until `tool_search` (or a lazy activator) promotes it.
 *   Upstream `deferred` maps here.
 * - `eval`: active but withheld from the model whenever the eval tool is registered; callable as
 *   `tool.<name>()` inside eval cells. Upstream `codemode` maps here.
 * - `model-only`: declared to the model while active, never callable from other tools.
 * - `hidden`: registered but unreachable. Activating it has no effect.
 */
export type ToolExposure = "direct" | "search" | "eval" | "model-only" | "hidden";

/** Upstream exposure literals accepted on {@link ToolDefinition.exposure}; normalized to fork values. */
export type ToolExposureAlias = "deferred" | "codemode";

/**
 * Globals a tool contributes to the persistent eval kernels while it is active. Each snippet runs before a cell
 * only when one of `exports` is missing, and calls the tool through the ordinary `tool.<name>()` helper; a
 * deactivated tool's exports are removed before the next cell. `documentation` is one line rendered into the
 * eval prompt's helper list while the tool is active.
 */
export interface KernelPreludeContribution {
	/** JavaScript statements that assign every name in `exports` onto `globalThis`. */
	readonly javascript: string;
	/** Python statements that bind every name in `exports` in the kernel namespace. */
	readonly python: string;
	readonly documentation: string;
	/** Global names the snippets define; must not shadow a built-in kernel helper such as `display` or `tool`. */
	readonly exports: readonly string[];
}

/** One permission request a tool's own parser derives from a call's input (see {@link ToolDefinition.permissionParser}). */
export interface ToolPermissionRequest {
	/** Permission class matched against rules, e.g. `"my_tool"` for `my_tool:read=allow`. */
	readonly permission: string;
	/** Patterns this call is checked against. */
	readonly patterns: readonly string[];
	/** Patterns an "always" approval of this call records. */
	readonly always: readonly string[];
	/** An `ask` decision for this call is approved without a prompt; an `allow` or `deny` rule still decides first. */
	readonly autoApproveAsk?: true;
}

/**
 * Hints about what a tool does, with the meaning of MCP tool annotations. They come from the tool's
 * author and are not verified; permission extensions can use them to decide which calls to confirm.
 */
export interface ToolAnnotations {
	/** The tool does not modify its environment. */
	readOnlyHint?: boolean;
	/** The tool may delete or overwrite data, rather than only add to it. Meaningful when not read-only. */
	destructiveHint?: boolean;
	/** Repeating a call with the same arguments has no further effect. Meaningful when not read-only. */
	idempotentHint?: boolean;
	/** The tool reaches an open world of external entities, such as the web, rather than a closed domain. */
	openWorldHint?: boolean;
}

/** A group of related tools, such as the tools of one MCP server. Codemode tools list them together. */
export interface ToolNamespace {
	/** For example `mcp__docs`. */
	name: string;
	/** Shown once above the group's tools. */
	description?: string;
}

/** The tools of a session as {@link ToolDefinition.prepareLoadout} sees them. */
export interface ToolLoadout {
	/** Tools declared to the model (the active tools), in order, with their original descriptions. */
	readonly declared: readonly AgentTool[];
	/** Tools callable through `ctx.executeTool()`. */
	readonly callable: readonly AgentTool[];
	/** Every registered tool. */
	readonly registered: readonly AgentTool[];
	getExposure(name: string): ToolExposure;
	getNamespace(name: string): ToolNamespace | undefined;
}

/** Changes {@link ToolDefinition.prepareLoadout} makes to what the model sees. */
export interface ToolLoadoutChanges {
	/** Model-facing descriptions of declared tools, by tool name. */
	descriptions?: Readonly<Record<string, string>>;
	/**
	 * Declared tools whose declarations requests leave out. They stay active and callable, and the
	 * transcript still declares them, so the active set survives `/tree` and resume.
	 */
	hiddenDeclarations?: readonly string[];
}

export type ToolPlacement = "server" | "child";

/**
 * Tool definition for registerTool().
 */
/** A tool body loaded from a file on the session's tool child (senpi#3566). */
export interface ToolChildJob {
	readonly kind: string;
	args(params: unknown, toolCallId: string, ctx: ExtensionToolContext): unknown;
	/**
	 * Sees the job's result with the child generation it ran on, and may replace it: state that lives on the child (a
	 * PTY session) is gone once that generation exits, which only the server can tell apart from "never existed".
	 */
	result?(params: unknown, value: AgentToolResult<unknown>, generation: number): AgentToolResult<unknown>;
	/**
	 * Where one call runs. State the server owns (a monitor's session) is reached on the server, the child's own on the
	 * child; `both` runs the server's body, then the child's job, and joins their content. Unset: always the child.
	 */
	placement?(params: unknown): "server" | "child" | "both";
	/** Receives what a job of this kind reported later from the child (`wake`), with the generation it came from. */
	wake?(value: unknown, generation: number): void;
	/** Told when a child generation exited: state that lived on it is gone. */
	childExited?(generation: number): void;
}

export interface ToolChildModule {
	readonly path: string;
	readonly export: string;
}

/**
 * A module the session may run on its tool child (`ctx.offload(id, ...)`), registered with `pi.registerChildModule`.
 * File-backed only: `module` is a path (relative to the registering extension's file, or absolute) whose `export`
 * receives `(args, host)` - the same host object (`signal`, `call`, `complete`, `reserved`, `listTools`, `authorize`,
 * `withFileLock`) on both runtimes. Under `--tool-runtime child` it runs on the session's child; under `in-process` the
 * server imports the same module and runs it directly, its host calls answered by the session in the same way. `idempotent` lets a job lost to a child exit run once more.
 */
export interface ChildModuleRegistration {
	readonly id: string;
	readonly module: string;
	readonly export: string;
	readonly idempotent?: boolean;
}

export interface RegisteredChildModule {
	readonly registration: ChildModuleRegistration;
	/** The registering extension's source, which a relative `module` path resolves against. */
	readonly sourceInfo: SourceInfo;
}

export interface OffloadOptions {
	readonly signal?: AbortSignal;
	/**
	 * Fails the job `tool_child_deadline` after this long, on either runtime; the default is the module job's own
	 * deadline. Must be a finite number above 0, else `offload` rejects with `offload_bad_options`.
	 */
	readonly deadlineMs?: number;
}

export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown, TState = any> {
	/** Tool name (used in LLM tool calls) */ name: string;
	/** Human-readable label for UI */
	label: string;
	/** Description for LLM */
	description: string;
	/**
	 * Initial model-exposure policy. Defaults to `"direct"`.
	 *
	 * `"eval"` means registered and active but withheld from the model whenever the eval tool is registered;
	 * it remains callable as `tool.<name>()`.
	 *
	 * This is not a permission boundary: explicit `setActiveTools()` calls or host configuration may still activate
	 * a search-exposed tool.
	 *
	 * Upstream literals are accepted and normalized: `"deferred"` -> `"search"`, `"codemode"` -> `"eval"`.
	 */
	exposure?: ToolExposure | ToolExposureAlias;
	/** Supplemental capability text indexed by `tool_search`; never sent to the model and ignored unless exposure is `"search"`. */
	searchText?: string;
	/** Synonyms and domain terms indexed by `tool_search` with the same weight as tool names; never sent to the model. */
	searchKeywords?: readonly string[];
	/** Organizational filter group for `tool_search`; defaults to a host-derived extension label. */
	searchGroup?: string;
	/**
	 * Whether `tool_search` and inactive-tool execution may lazily activate this tool. Defaults to true.
	 * When false, lazy activators must not run, but explicit `setActiveTools()` calls may still activate the tool.
	 */
	allowLazyActivation?: boolean;
	/**
	 * Optional one-line snippet for the Available tools section in the default system prompt. Custom tools are omitted
	 * from that section when this is not provided. Promoting a search-exposed tool carrying prompt text rebuilds the
	 * system prompt and may invalidate the provider prompt-cache prefix.
	 */
	promptSnippet?: string;
	/**
	 * Optional guideline bullets appended to the default system prompt Guidelines section when this tool is active.
	 * Promoting a search-exposed tool carrying prompt text rebuilds the system prompt and may invalidate the provider
	 * prompt-cache prefix.
	 */
	promptGuidelines?: string[];
	/**
	 * Optional guideline bullets that replace `promptGuidelines` when the active prompt preset renders the full
	 * (pre-diet) shared sections (senpi#5665). Omitted means `promptGuidelines` renders there too.
	 */
	fullPromptGuidelines?: string[];
	/** Optional eval-kernel globals installed while this tool is active; see {@link KernelPreludeContribution}. */
	kernelPrelude?: KernelPreludeContribution;
	/**
	 * Optional permission parsing for this tool: the permission-system checks the returned requests instead of one
	 * catch-all request named after the tool, so rules can grant tiers such as `my_tool:read=allow`. A built-in
	 * parser for the same tool name always wins.
	 */
	permissionParser?: (input: Record<string, unknown>, cwd: string) => ToolPermissionRequest[];
	/** Parameter schema (TypeBox) */
	parameters: TParams;
	/** Optional OpenAI Responses freeform tool metadata. */
	freeform?: FreeformToolFormat;
	/** Optional provider-side constrained sampling request for this tool. Set false to explicitly disable it, equivalent to leaving it undefined. */
	constrainedSampling?: false | ConstrainedSamplingConfig;
	/** Controls whether ToolExecutionComponent renders the standard colored shell or the tool renders its own framing. */
	renderShell?: "default" | "self";

	/** Optional compatibility shim to prepare raw tool call arguments before schema validation. Must return an object conforming to TParams. */
	prepareArguments?: (args: unknown) => Static<TParams>;

	/**
	 * JSON Schema of `structuredContent` in successful results. Tools that declare it should always
	 * set `structuredContent`; codemode scripts then receive it instead of the text content.
	 */
	outputSchema?: TSchema;

	/** Group the tool belongs to, for example its MCP server. */
	namespace?: ToolNamespace;

	/** Hints about what the tool does, for example from an MCP server. */
	annotations?: ToolAnnotations;

	/**
	 * What a call can do to the workspace. `"read"` tools run while a tool barrier is armed; anything else,
	 * including a tool that leaves this unset, waits for its release (senpi#3717).
	 */
	workspaceEffect?: ToolWorkspaceEffect;

	/**
	 * Whether registering the tool activates it. Default: `true` for `direct` and `model-only` tools;
	 * other exposures are never activated on registration. A tool with `defaultActive: false` is
	 * activated by naming it in `--tools` or the `defaultTools` setting, or with `setActiveTools()`.
	 */
	defaultActive?: boolean;

	/**
	 * Adjust how the loadout is presented to the model while this tool is active. Called whenever
	 * the active tools change. Tools that orchestrate other tools use it, for example to list the
	 * callable tools in their own description.
	 */
	prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;

	/**
	 * Per-tool execution mode override.
	 * - "sequential": this tool must execute one at a time with other tool calls.
	 * - "parallel": this tool can execute concurrently with other tool calls.
	 *
	 * If omitted, the default execution mode applies.
	 */
	executionMode?: ToolExecutionMode;

	/** Where this tool's work runs once the per-session tool child exists (senpi#3566). */
	placement?: ToolPlacement;
	/**
	 * The side of a split session this tool belongs on (see {@link HandlerRegistrationOptions.runs}). It is recorded
	 * with the definition only: the tool still registers on every side, and {@link ToolDefinition.placement} keeps
	 * its meaning.
	 */
	runs?: ExtensionSide;
	/**
	 * The tool acts on the session that calls it (its entries, goal, tool search, wakeups or placement). A hand still
	 * advertises it to a loop that runs elsewhere, marked with this flag in its `describe_tools` declaration
	 * (senpi#6749), so that loop calls it with its session's state. Recorded only; nothing else reads it.
	 */
	sessionBound?: boolean;
	/**
	 * The file-backed body a `"child"`-placed tool runs on the session's tool child (senpi#3566). `path` is absolute or
	 * relative to the registering extension file and must stay inside that extension's directory; `export` names a
	 * function that receives `{ params, toolCallId }` and returns a structured-cloneable tool result. Without it a
	 * child-placed tool reports `tool_runtime_unavailable` under `--tool-runtime child`; `execute` still runs in-process.
	 */
	childModule?: ToolChildModule;
	/**
	 * A child-placed tool whose body is a tool-child job kind (built-in tools that keep state on the child, such as the
	 * terminal's PTY sessions) instead of a `childModule`: `args` builds the job's arguments on the server from the call.
	 */
	childJob?: ToolChildJob;
	/** Set by built-in tool factories that capture injected operations or a policy override; such a definition always executes on the session's server process, even when {@link ToolDefinition.placement} is `"child"`, and the dispatcher logs one notice per tool when it pins one. */
	serverPinned?: boolean;

	/** Execute the tool. */
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<TDetails>>;

	/** Custom rendering for tool call display */
	renderCall?: (args: Static<TParams>, theme: Theme, context: ToolRenderContext<TState, Static<TParams>>) => Component;

	/** Custom rendering for tool result display */
	renderResult?: (
		result: AgentToolResult<TDetails>,
		options: ToolRenderResultOptions,
		theme: Theme,
		context: ToolRenderContext<TState, Static<TParams>>,
	) => Component;
}

/** Resolve the effective search-exposure metadata for a tool definition. */
export function normalizeToolExposure(
	definition: Pick<
		ToolDefinition,
		"exposure" | "searchText" | "searchKeywords" | "searchGroup" | "allowLazyActivation"
	>,
): {
	exposure: ToolExposure;
	searchText?: string;
	searchKeywords: readonly string[];
	searchGroup?: string;
	allowLazyActivation: boolean;
} {
	const exposure = toForkToolExposure(definition.exposure);
	return {
		exposure,
		searchText: exposure === "search" ? definition.searchText : undefined,
		searchKeywords: definition.searchKeywords ?? [],
		searchGroup: definition.searchGroup,
		allowLazyActivation: definition.allowLazyActivation !== false,
	};
}

function toForkToolExposure(exposure: ToolDefinition["exposure"]): ToolExposure {
	switch (exposure) {
		case "search":
		case "deferred":
			return "search";
		case "eval":
		case "codemode":
			return "eval";
		case "model-only":
		case "hidden":
			return exposure;
		case "direct":
		case undefined:
			return "direct";
	}
}

type AnyToolDefinition = ToolDefinition<any, any, any>;

/**
 * Preserve parameter inference for standalone tool definitions.
 *
 * Use this when assigning a tool to a variable or passing it through arrays such
 * as `customTools`, where contextual typing would otherwise widen params to
 * `unknown`.
 */
export function defineTool<TParams extends TSchema, TDetails = unknown, TState = any>(
	tool: ToolDefinition<TParams, TDetails, TState>,
): ToolDefinition<TParams, TDetails, TState> & AnyToolDefinition {
	return tool as ToolDefinition<TParams, TDetails, TState> & AnyToolDefinition;
}

// ============================================================================
// Startup/Resource Events
// ============================================================================

export interface ProjectTrustEvent {
	type: "project_trust";
	cwd: string;
}

export type ProjectTrustEventDecision = "yes" | "no" | "undecided";

export interface ProjectTrustEventResult {
	trusted: ProjectTrustEventDecision;
	remember?: boolean;
}

export interface ProjectTrustContext {
	cwd: string;
	mode: ExtensionMode;
	hasUI: boolean;
	ui: Pick<ExtensionUIContext, "select" | "confirm" | "input" | "notify">;
}

export type ProjectTrustHandler = (
	event: ProjectTrustEvent,
	ctx: ProjectTrustContext,
) => Promise<ProjectTrustEventResult> | ProjectTrustEventResult;

/** Fired after session_start to allow extensions to provide additional resource paths. */
export interface ResourcesDiscoverEvent {
	type: "resources_discover";
	cwd: string;
	reason: "startup" | "reload";
	/**
	 * Capability signal: this host accepts `{ path, scope }` entries in the result. Hosts that
	 * predate scoped entries omit the field, so a handler that must run on both returns plain
	 * paths when it is absent.
	 */
	scopedEntries: true;
}

/**
 * A resource path contributed by `resources_discover`. A bare string inherits its scope from the
 * contributing extension: `system` when that extension is builtin, or when it is a system package
 * and the path lies inside the package; `temporary` otherwise. The object form pins the scope
 * explicitly, e.g. `{ path, scope: "user" }` for user-owned data a system extension surfaces.
 */
export type ResourceDiscoverEntry = string | { path: string; scope?: SourceScope };

/** Result from resources_discover event handler */
export interface ResourcesDiscoverResult {
	skillPaths?: ResourceDiscoverEntry[];
	promptPaths?: ResourceDiscoverEntry[];
	themePaths?: ResourceDiscoverEntry[];
	/** Hook config paths discovered after initial session_start; visible to later hooks and reloads. */
	hookPaths?: ResourceDiscoverEntry[];
	/**
	 * Names of the only skills to list, whatever their source: default roots, packages, the CLI, any extension's
	 * `skillPaths`. Every list returned narrows the set (their intersection); each reload starts from none.
	 */
	skillAllowList?: readonly string[];
}

/**
 * Fired when an extension registers or unregisters an MCP server after the extensions are bound
 * (see {@link ExtensionAPI.registerMcpServer}). Servers registered while extensions load are read
 * with `pi.getMcpServers()` on `session_start`. Handling this event marks an extension as the one
 * that connects registered servers.
 */
export interface McpServersChangeEvent {
	type: "mcp_servers_change";
	/** Every registered server after the change. */
	servers: RegisteredMcpServer[];
}

// ============================================================================
// Session Events
// ============================================================================

/** Fired when a session is started, loaded, or reloaded */
export interface SessionStartEvent {
	type: "session_start";
	/** Diagnostic startup: built-in MCP attach and cache prewarm are skipped; every other handler runs; no turn starts. */
	readonly sizesOnly?: boolean;
	/** Why this session start happened. */
	reason: "startup" | "reload" | "new" | "resume" | "fork";
	/** Initial model resolver branch, when the session was resolved during this startup. */
	initialModelProvenance?: InitialModelProvenance;
	/** Previously active session file. Present for "new", "resume", and "fork". */
	previousSessionFile?: string;
	/**
	 * `false` when no client is attached to this start (a host reopening a parked session). Engine-originated
	 * turns are held until real input or an explicit Resume (senpi#3853). Attaching releases nothing.
	 */
	attended?: boolean;
	/**
	 * `true` when a host reopened this session because it was live when the previous host ended (a crash, a clean
	 * stop or a handoff, senpi#7020). Automatic turns continue as that host left them: only the holds the restart
	 * itself caused are released.
	 */
	continued?: boolean;
}

/** Sources released by real input or an explicit Resume; goal handlers revalidate current state. */
export interface HeldWakesReleasedEvent {
	type: "held_wakes_released";
	sources: Record<string, number>;
}

export type HeldWakesReleasedEventResult = undefined;

/** A hold record on this session (senpi#3811): `session_hold` (user Stop), `run_fence`, `inherited_hold`, `unattended`. */
export interface SessionHoldRecord {
	kind: string;
	key: string;
	data?: unknown;
}

/** Fired when this session becomes paused or resumed; a run fence alone does not pause it. Omo propagates a Stop to its run. */
export interface SessionHoldChangedEvent {
	type: "session_hold_changed";
	change: "paused" | "resumed";
	pauseSeq: number;
	holds: SessionHoldRecord[];
}

/** Fired when the current session metadata changes. */
export interface SessionInfoChangedEvent {
	type: "session_info_changed";
	/** Current normalized session name. Undefined when the name is cleared. */
	name: string | undefined;
}

/** Fired when the last client detaches from a retained in-process RPC session. */
export interface SessionParkedEvent {
	type: "session_parked";
}

/** Fired when the first client reattaches to an open, parked in-process RPC session. */
export interface SessionResumedEvent {
	type: "session_resumed";
}

/** Fired before switching to another session (can be cancelled) */
export interface SessionBeforeSwitchEvent {
	type: "session_before_switch";
	reason: "new" | "resume";
	targetSessionFile?: string;
}

/** Fired before forking a session (can be cancelled) */
export interface SessionBeforeForkEvent {
	type: "session_before_fork";
	entryId: string;
	position: "before" | "at";
}

/**
 * Fired before a full session reload (`/reload`, `ctx.reload()`, or the
 * config-reload hot path) tears down and rebuilds the extension runtime.
 * Cancelling prevents the reload entirely: no `session_shutdown` is emitted and
 * no resources are reloaded. Use this to protect work that a reload would
 * destroy (e.g. running background children owned by the extension runtime).
 */
export interface SessionBeforeReloadEvent {
	type: "session_before_reload";
}

/** Fired before context compaction (can be cancelled or customized) */
export interface SessionBeforeCompactEvent {
	type: "session_before_compact";
	/** Route source that requested compaction. This always preserves the source and is never used for rejection causes. */
	reason: CompactionReason;
	/** Whether the caller intends to retry the interrupted operation after compaction succeeds. */
	willRetry: boolean;
	/** Unique identifier tying before/after compaction events for one request. */
	requestId: string;
	preparation: CompactionPreparation;
	branchEntries: SessionEntry[];
	customInstructions?: string;
	signal: AbortSignal;
}

/**
 * Fired by manual compaction (`/compact`, RPC) and `ctx.compact()` when native preparation finds nothing to
 * summarize, so `session_before_compact` cannot fire. It fires inside the compaction lifecycle, after the active
 * turn is aborted and `compaction_start`. An extension that owns compaction returns a `compaction` to serve the
 * request; with no result the native "Already compacted" / "Nothing to compact" refusal stands. Additive:
 * `session_before_compact` is unchanged.
 */
export interface SessionCompactRequestedEvent {
	type: "session_compact_requested";
	/** `manual` for `/compact` and RPC (and `ctx.compact()` in interactive mode), `extension` for headless `ctx.compact()`. */
	reason: "manual" | "extension";
	/** The compaction request this event serves; `compaction_start` and `compaction_end` carry the same id. */
	requestId: string;
	/** Why native preparation is empty: the branch already ends in a compaction, or it is too small. */
	nativeOutcome: "already-compacted" | "too-small";
	branchEntries: SessionEntry[];
	customInstructions?: string;
	/** Aborted when the compaction is aborted or superseded; an owner stops its own summarization on it. */
	signal: AbortSignal;
}

/**
 * Fired after context compaction, including rejections. Discriminated on
 * `accepted` so extension handlers get correct narrowing: only accepted events
 * carry a `compactionEntry`; rejected events carry the `rejectionCause`. Prior
 * to plan Section 1 the rejected shape was never emitted and its bookkeeping
 * branches in builtin extensions were dead code.
 */
export type SessionCompactEvent = SessionCompactAcceptedEvent | SessionCompactRejectedEvent;

export interface SessionCompactAcceptedEvent {
	type: "session_compact";
	/** Route source that requested compaction. Never source-swap this on rejection. */
	reason: CompactionReason;
	/** Unique identifier tying before/after compaction events for one request. */
	requestId: string;
	accepted: true;
	rejectionCause?: never;
	/** Appended compaction entry. Always present on accepted events. */
	compactionEntry: CompactionEntry;
	fromExtension: boolean;
	/** True when the aborted turn is retried after this compaction (overflow recovery) */
	willRetry: boolean;
}

export interface SessionCompactRejectedEvent {
	type: "session_compact";
	reason: CompactionReason;
	requestId: string;
	accepted: false;
	/**
	 * Why this compaction attempt was rejected. Example: an extension cancelling
	 * manual compaction emits
	 * `{ reason: "manual", accepted: false, rejectionCause: "cancelled-by-extension" }`,
	 * never `{ reason: "extension" }`.
	 */
	rejectionCause: CompactionRejectionCause;
	compactionEntry?: undefined;
	fromExtension: false;
	willRetry: false;
}

/** Fired after context compaction fails or is aborted */
export interface SessionCompactFailedEvent {
	type: "session_compact_failed";
	/** What triggered the compaction: manual /compact, the context threshold, or context overflow recovery */
	reason: "manual" | "threshold" | "overflow";
	/** Error text when compaction failed for a non-abort reason. */
	errorMessage?: string;
	/** True when compaction was cancelled or aborted. */
	aborted: boolean;
	/** True when the aborted turn would have been retried after this compaction (overflow recovery) */
	willRetry: boolean;
	/** True when the failing compaction content came from a session_before_compact handler. */
	fromExtension: boolean;
}

/** Fired before an extension runtime is torn down due to quit, reload, or session replacement. */
export interface SessionShutdownEvent {
	type: "session_shutdown";
	reason: "quit" | "reload" | "new" | "resume" | "fork";
	/** Destination session file when shutting down due to session replacement. */
	targetSessionFile?: string;
	/**
	 * The session was closed on request with a graceful close (oh-my-openagent#14313): stop the work it would
	 * otherwise restore on a reopen (monitors, loops) and leave state that reads as cleanly stopped.
	 */
	closed?: true;
	/**
	 * Per-handler signal the host aborts when this handler exceeds
	 * `sessionShutdownHandlerTimeoutMs`; teardown then continues without it.
	 * Long shutdown work should observe it. Absent on hosts that predate the
	 * shutdown handler budget.
	 */
	signal?: AbortSignal;
}

/** Fired when the user aborts the session outside an active agent run (retry backoff, compaction, or queued continuation), stopping in-flight work without an agent_end that carries abortSource. Extensions that track run-progress state (e.g. goal) use this to mark their state as user-interrupted. */
export interface SessionAbortEvent {
	type: "session_abort";
}

/**
 * Fired when the session is released to move to another device, while this runtime is still live. Write the state
 * this extension keeps for the session outside the session folder (records, logs, finished child sessions) into
 * `dir`; it travels in the move's bundle. A handler that throws, or is still running at the `session_shutdown`
 * handler budget, refuses the move: nothing is sealed.
 */
export interface SessionMoveExportEvent {
	type: "session_move_export";
	moveId: string;
	/**
	 * An empty folder for this release attempt; write under a subfolder named after the extension. Only the attempt
	 * that seals the session is bundled, so a write after `signal` aborted never reaches the move.
	 */
	dir: string;
	/** Aborted when the host stops waiting on this handler (the `session_shutdown` handler budget's hard cap). */
	signal: AbortSignal;
}

/**
 * Fired on the receiving device right after `session_start` of an open that finds state a move brought in, with a
 * copy of the folder the sender's extensions filled. Restore from it. The state is marked restored and removed only
 * when every handler returned without throwing within the `session_shutdown` handler budget; otherwise every handler
 * gets it again on the next open (`redelivered: true`), as after a crash before that mark. Handlers must therefore be
 * idempotent: restoring the same state twice must leave the same result as restoring it once.
 */
export interface SessionMoveImportEvent {
	type: "session_move_import";
	moveId: string;
	/** This delivery's own copy: what a handler does to it after `signal` aborted never reaches a later delivery. */
	dir: string;
	/** True when this state was delivered before and not marked restored (an earlier attempt failed or crashed). */
	redelivered: boolean;
	/** Aborted when the host stops waiting on this handler (the `session_shutdown` handler budget's hard cap). */
	signal: AbortSignal;
}

/**
 * Fired by a full stop of the session (`/stop all` or the `stop_session` tool, oh-my-openagent#14390). Stop every piece
 * of work this extension owns for the session for good, so none of it continues, wakes the session, or comes back on
 * the next open, and return what was stopped and what could not be. Each handler runs under the `session_shutdown`
 * handler budget; one that throws or is still running at its hard cap is reported as failed and the stop moves on.
 * A stop with nothing armed must succeed and report nothing.
 */
export interface SessionStopEvent {
	type: "session_stop";
	/** Who asked for the stop: a person (`/stop all`) or the model (`stop_session`). */
	requestedBy: "user" | "agent";
	/** Aborted when the host stops waiting on this handler (the `session_shutdown` handler budget's hard cap). */
	signal: AbortSignal;
}

/**
 * One piece of work a `session_stop` handler ended; `kind` names its class (`goal`, `monitor`, `child`, ...). The kind
 * `extension` is reserved for the failure the host records when a handler throws, answers something that is not a
 * report, or runs past its cap; a handler must not report that kind itself, because the runner treats it as a host error.
 */
export interface SessionStopItem {
	kind: string;
	id: string;
	/** A short human name for the stop's report (a goal objective, a monitor description). */
	label?: string;
}

export interface SessionStopFailedItem extends SessionStopItem {
	reason: string;
}

/** A `session_stop` handler's answer; return undefined when the extension owns nothing a stop ends. */
export interface SessionStopResult {
	stopped: readonly SessionStopItem[];
	failed: readonly SessionStopFailedItem[];
}

/** One extension's part of a stop: its answer, or the failure the host recorded when it threw or ran past its cap. */
export interface SessionStopOwnerReport extends SessionStopResult {
	extensionPath: string;
}

/** Everything a stop ended, per owning extension, in handler order. */
export interface SessionStopReport {
	owners: readonly SessionStopOwnerReport[];
}

/** Fired on the old extension runner when a reload or session replacement rebuilds the runner and one or more extensions are absent from it. */
export interface SessionExtensionsRemovedEvent {
	type: "session_extensions_removed";
	reason: SessionShutdownEvent["reason"];
	removed: Array<{ path: string; resolvedPath: string }>;
}

/** Preparation data for tree navigation */
export interface TreePreparation {
	targetId: string;
	oldLeafId: string | null;
	commonAncestorId: string | null;
	entriesToSummarize: SessionEntry[];
	userWantsSummary: boolean;
	/** Custom instructions for summarization */
	customInstructions?: string;
	/** If true, customInstructions replaces the default prompt instead of being appended */
	replaceInstructions?: boolean;
	/** Label to attach to the branch summary entry */
	label?: string;
}

/** Fired before navigating in the session tree (can be cancelled) */
export interface SessionBeforeTreeEvent {
	type: "session_before_tree";
	preparation: TreePreparation;
	signal: AbortSignal;
}

/** Fired after navigating in the session tree */
export interface SessionTreeEvent {
	type: "session_tree";
	newLeafId: string | null;
	oldLeafId: string | null;
	summaryEntry?: BranchSummaryEntry;
	fromExtension?: boolean;
}

export type SessionEvent =
	| SessionStartEvent
	| HeldWakesReleasedEvent
	| SessionHoldChangedEvent
	| SessionInfoChangedEvent
	| SessionParkedEvent
	| SessionResumedEvent
	| SessionBeforeSwitchEvent
	| SessionBeforeForkEvent
	| SessionBeforeReloadEvent
	| SessionBeforeCompactEvent
	| SessionCompactRequestedEvent
	| SessionCompactEvent
	| SessionCompactFailedEvent
	| SessionShutdownEvent
	| SessionAbortEvent
	| SessionExtensionsRemovedEvent
	| SessionMoveExportEvent
	| SessionMoveImportEvent
	| SessionStopEvent
	| SessionBeforeTreeEvent
	| SessionTreeEvent;

// ============================================================================
// Agent Events
// ============================================================================

/**
 * Fired before each LLM call, after every `context` handler has run and Pi has restored
 * the prompt and tool state. `messages` is the full transcript including system messages,
 * and the result is sent as returned: the handler owns the prompt and tool declarations.
 */
export interface ContextWithSystemEvent {
	type: "context_with_system";
	messages: AgentMessage[];
}

/**
 * Fired before a provider request is sent. Can replace the payload, or refuse the request by throwing a
 * `ProviderRequestRefusedError`: the request is not sent and the call fails with that error.
 */
export interface BeforeProviderRequestEvent {
	type: "before_provider_request";
	payload: unknown;
	/** Effective request model after auth/base-url/upstream-model resolution. */
	model?: Model<Api>;
	/** Final header transform output for this request. Values are never persisted. */
	headers?: ProviderHeaders;
}

/**
 * Fired after request headers are assembled, before the provider HTTP call.
 * Handlers mutate `headers` in place (e.g. to inject tracing/session headers);
 * the return value is ignored. A `null` value deletes that header.
 */
export interface BeforeProviderHeadersEvent {
	type: "before_provider_headers";
	headers: ProviderHeaders;
}

/** Fired after a provider response is received and before the response stream is consumed. */
export interface AfterProviderResponseEvent {
	type: "after_provider_response";
	status: number;
	headers: Record<string, string>;
}

/** Fired for a parsed provider stream event before Pi normalizes it. */
export interface ProviderStreamEvent {
	type: "provider_stream_event";
	provider: ProviderId;
	api: Api;
	model: string;
	data: unknown;
}

/** Fired after user submits prompt but before agent loop. */
export interface BeforeAgentStartEvent {
	type: "before_agent_start";
	/** The raw user prompt text (after expansion). */
	prompt: string;
	/**
	 * Who started this turn: `"prompt"` for a user prompt (and a preview of one), `"delivery"` for an
	 * externally admitted session-control delivery, or `"extension"` for any other turn an extension
	 * triggered with `sendMessage(..., { triggerTurn: true })`. For either custom-message trigger,
	 * `prompt` is that message's text.
	 */
	trigger: "prompt" | "delivery" | "extension";
	/** Images attached to the user prompt, if any. */
	images?: ImageContent[];
	/** The fully assembled system prompt string. */
	systemPrompt: string;
	/** Structured options used to build the system prompt. Extensions can inspect this to understand what Pi loaded without re-discovering resources. */
	systemPromptOptions: BuildSystemPromptOptions;
	/**
	 * `true` when the host composes the next turn's system prompt ahead of any user prompt
	 * (the session-start prompt-cache prewarm). `prompt` is empty and no turn follows, so a
	 * handler must return the system prompt it would return for a real turn but must not
	 * consume one-shot state, start work, or change session state. Only handlers registered
	 * with `{ previewSafe: true }` receive a preview.
	 */
	preview?: boolean;
}

/** The side of a split session a registration runs on: the agent loop (`"brain"`) or tool execution (`"hand"`). */
export type ExtensionSide = "brain" | "hand";

/** Registration options every `pi.on(event, handler, options)` call accepts. */
export interface HandlerRegistrationOptions {
	/**
	 * The side this handler runs on when a session's agent loop (`"brain"`) and its tool execution (`"hand"`)
	 * run as separate processes: a split-local hand (`pi.placement === "hand"`) does not register a `"brain"`
	 * handler, because its loop runs that one. Omitted, the handler registers wherever the extension loads, as before
	 * `runs` existed. A fused session, where one process is both sides, and a hosted hand, the home of the loop's
	 * extension hooks, register every handler whatever this says.
	 */
	runs?: ExtensionSide;
}

/** Omit `tools` to observe every call. Targets are exact tool names, not patterns. */
export interface ToolHookOptions extends HandlerRegistrationOptions {
	tools?: readonly string[];
}

/**
 * Registration options for the provider request and stream hooks (`before_provider_request`, `provider_stream_event`,
 * `after_provider_response`).
 */
export interface ProviderHookOptions extends HandlerRegistrationOptions {
	/**
	 * The providers whose requests or streams this handler reads or changes; omitted, every provider. A hand advertises
	 * these to a hosted brain so it knows which calls need the device's hooks (hosted model-key custody CK21). The
	 * declaration never filters dispatch: the handler still receives every event wherever it runs.
	 */
	providers?: readonly ProviderId[];
}

/** Registration options of the handlers that may change a session's system prompt (`before_agent_start`, `model_select`). */
export interface SystemPromptHandlerOptions extends HandlerRegistrationOptions {
	/**
	 * Declares that the text this handler returns (`systemPrompt`, and a `before_agent_start` `message`) comes from the
	 * engine and the handler's own fixed copy, never from files, memory, user configuration or other per-user context.
	 * In a session whose grants omit `extensions.prompt` (senpi#7944) only such handlers change the prompt: every other
	 * handler still runs, and its returned text is discarded.
	 */
	policySafe?: boolean;
}

/** Registration options for `pi.on("before_agent_start", handler, options)`. */
export interface BeforeAgentStartHandlerOptions extends SystemPromptHandlerOptions {
	/**
	 * Declares that the handler has no side effects when `event.preview` is `true`: it only
	 * computes the system prompt a real turn would get, and consumes no one-shot state,
	 * starts no work, and changes nothing a later turn observes. Only preview-safe handlers
	 * run in a preview; while any registered `before_agent_start` handler is not preview-safe,
	 * the host skips previews (and with them the session-start prompt-cache prewarm).
	 */
	previewSafe?: boolean;
	/**
	 * Runs the handler after every handler registered without it, on real turns and previews alike;
	 * run-last handlers keep their registration order among themselves, except that builtin run-last
	 * handlers run after every other extension's, so MCP server instructions always close the system
	 * prompt (senpi#4448).
	 */
	runLast?: boolean;
}

/** Registration options for `pi.on("context", handler, options)` and `pi.on("context_with_system", handler, options)`. */
export interface ContextHandlerOptions extends HandlerRegistrationOptions {
	/**
	 * Opt-in performance declaration (senpi#2525). `false` declares that the handler never
	 * mutates a message object — or anything nested in one — in place; it may still return a
	 * new list holding new message objects. When every `context` and `context_with_system`
	 * handler about to run declares this, the runner shares the live transcript objects with
	 * those handlers instead of deep-cloning the whole context every turn. While any handler
	 * has not declared it, behavior is unchanged: one deep clone up front, and in-place edits
	 * stay isolated from the runtime transcript.
	 */
	mutatesMessages?: boolean;
}

/** Fired when an agent loop starts */
export interface AgentStartEvent {
	type: "agent_start";
}

/** Fired when an agent loop ends */
export interface AgentEndEvent {
	type: "agent_end";
	messages: AgentMessage[];
	/** True when the agent run ended through an abort rather than normal completion. */
	aborted?: boolean;
	/** Whether the session will automatically retry or fall back after this end event. */
	willRetry?: boolean;
	/** Present when the host can attribute the abort to a user action or internal operation. */
	abortSource?: "user" | "system" | "provider";
	/**
	 * Present on a system abort the turn deadline lease caused (`turn_inactivity_ms` or
	 * `turn_max_runtime_ms`). A deadline stop is never auto-continued: goal continuations,
	 * monitor backstops and hidden nudges hold off until admitted user input clears the hold.
	 */
	deadline?: { kind: "inactivity" | "max_runtime"; limitMs: number; elapsedMs: number };
}

export type AgentActivityOutcome = "completed" | "aborted" | "error";

export interface CustomEntryDraft {
	type: "custom";
	customType: string;
	data?: unknown;
}

export interface CustomMessageEntryDraft {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	display: boolean;
	details?: unknown;
}

export interface ContextEditEntryDraft {
	type: "context_edit";
	targetId: string;
	replacement: ContextEditEntry["replacement"];
}

export interface CompactionEntryDraft {
	type: "compaction";
	summary: string;
	/** Null creates a self-retaining compaction that keeps no preceding entries. */
	firstKeptEntryId: string | null;
	details?: unknown;
	usage?: Usage;
}

export type SessionBoundaryDraft =
	| CustomEntryDraft
	| CustomMessageEntryDraft
	| ContextEditEntryDraft
	| CompactionEntryDraft;

export interface BoundaryContextPreview {
	contextEntries: ProjectedSessionEntry[];
	contextMessages: AgentMessage[];
	llmMessages: Message[];
	pendingMessages: AgentMessage[];
	canContinue: boolean;
}

export interface BoundaryState {
	entries: SessionBoundaryDraft[];
	continue: boolean;
	context: BoundaryContextPreview;
	outcome: AgentActivityOutcome;
}

export interface BoundaryResult {
	entries?: SessionBoundaryDraft[];
	continue?: boolean;
}

/** Fired before final settlement. May append entries and ensure one next provider request. */
export interface AgentBeforeSettleEvent extends BoundaryState {
	type: "agent_before_settle";
}

/** Fired after an agent run has fully settled and no automatic retry, compaction, or queued continuation will run. */
export interface AgentSettledEvent {
	type: "agent_settled";
	/**
	 * Present when every fallback rung failed and at least one failure was limit-shaped. `resumeAt`
	 * (epoch ms) is the soonest future reset the run named, or the latest past reset if all passed.
	 * It is absent only when no reset was collected. Outage-only exhaustion keeps provider recovery.
	 */
	fallbackExhausted?: { resumeAt?: number };
}

export type UIPromptKind = "select" | "confirm" | "input" | "editor" | "custom" | "question";

/** Fired when Pi starts waiting on a blocking user-facing extension UI prompt. */
export interface UIPromptStartEvent {
	type: "ui_prompt_start";
	reason: "ui_prompt";
	kind: UIPromptKind;
	title?: string;
}

/** Fired when Pi is no longer waiting on a blocking user-facing extension UI prompt. */
export interface UIPromptEndEvent {
	type: "ui_prompt_end";
	reason: "ui_prompt";
	kind: UIPromptKind;
	title?: string;
}

/** Fired at the start of each turn */
export interface TurnStartEvent {
	type: "turn_start";
	turnIndex: number;
	timestamp: number;
}

/** Fired at the end of each turn */
export interface TurnEndEvent extends BoundaryState {
	type: "turn_end";
	turnIndex: number;
	message: AgentMessage;
	toolResults: ToolResultMessage[];
	messageEntryId: string;
	toolResultEntryIds: string[];
}

/** Fired when a message starts (user, assistant, or toolResult) */
export interface MessageStartEvent {
	type: "message_start";
	message: AgentMessage;
}

/** Fired during assistant message streaming with token-by-token updates */
export interface MessageUpdateEvent {
	type: "message_update";
	message: AgentMessage;
	assistantMessageEvent: AssistantMessageEvent;
}

/** Fired when a message ends */
export interface MessageEndEvent {
	type: "message_end";
	message: AgentMessage;
}

/** Fired when a tool starts executing */
export interface ToolExecutionStartEvent {
	type: "tool_execution_start";
	toolCallId: string;
	toolName: string;
	args: any;
	/** Set when another tool (for example a codemode script) made this call. */
	parentToolCallId?: string;
}

/** Fired during tool execution with partial/streaming output */
export interface ToolExecutionUpdateEvent {
	type: "tool_execution_update";
	toolCallId: string;
	toolName: string;
	args: any;
	partialResult: any;
	/** Set when another tool (for example a codemode script) made this call. */
	parentToolCallId?: string;
}

/** Fired when a tool finishes executing */
export interface ToolExecutionEndEvent {
	type: "tool_execution_end";
	toolCallId: string;
	toolName: string;
	result: any;
	isError: boolean;
	/** Set when another tool (for example a codemode script) made this call. */
	parentToolCallId?: string;
}

// ============================================================================
// Model Events
// ============================================================================

export type ModelSelectSource = "set" | "cycle" | "restore" | "fallback" | "fallback-revert";

/**
 * Fired when an extension-registered provider's OAuth login starts, before the provider's own login code runs.
 * Every handler is awaited in order, so a host can acquire what the login needs first (for example download and
 * pin the Claude Code binary and set `CLAUDE_CODE_EXECUTABLE`). A handler that throws is reported and the login
 * still runs. There is no handler budget: the login's own cancel and idle timeout bound it, through `signal`.
 */
export interface ProviderLoginStartEvent {
	type: "provider_login_start";
	/** The provider id passed to `pi.registerProvider`. */
	provider: string;
	/** Aborts when the login is cancelled. */
	signal: AbortSignal;
	/** Shows a progress line in the login UI. */
	progress: (message: string) => void;
}

/** Fired when a new model is selected */
export interface ModelSelectEvent {
	type: "model_select";
	model: Model<any>;
	previousModel: Model<any> | undefined;
	source: ModelSelectSource;
	/** The active system prompt before model_select handlers run. */
	systemPrompt: string;
	/** Structured options used to build the base system prompt. */
	systemPromptOptions: BuildSystemPromptOptions;
}

export interface ModelSelectEventResult {
	/** Replace the active system prompt after the model switch. `null` resets to the base senpi prompt. */
	systemPrompt?: string | null;
	/** Human-readable name for the prompt that became active. */
	systemPromptName?: string;
}

/** Fired when the active system prompt changes. */
export interface SystemPromptChangeEvent {
	type: "system_prompt_change";
	systemPrompt: string;
	previousSystemPrompt: string;
	systemPromptName?: string;
	model: Model<any>;
	previousModel: Model<any> | undefined;
	source: "model_select";
}

/** Fired when a new thinking level is selected */
export interface ThinkingLevelSelectEvent {
	type: "thinking_level_select";
	level: ThinkingLevel;
	previousLevel: ThinkingLevel;
}

/**
 * Fired after the active tool set gains tools: `pi.setActiveTools()`, tool_search promotion, or a
 * by-name call that lazily activates a deferred tool. Notification-only; `toolNames` lists only the
 * newly active tools.
 */
export interface ToolActivatedEvent {
	type: "tool_activated";
	toolNames: string[];
}

// ============================================================================
// User Bash Events
// ============================================================================

/** Fired when user executes a bash command via ! or !! prefix */
export interface UserBashEvent {
	type: "user_bash";
	/** The command to execute */
	command: string;
	/** True if !! prefix was used (excluded from LLM context) */
	excludeFromContext: boolean;
	/** Current working directory */
	cwd: string;
}

// ============================================================================
// Input Events
// ============================================================================

/**
 * Source of user input. `session_control` is a message another sender delivered through external admission (a
 * messenger gateway or another session) while the agent waited on a blocking question; it reaches `input` handlers
 * only for interception (`handled`), and a `transform` result is ignored for it (senpi#3786).
 */
export type InputSource = "interactive" | "rpc" | "extension" | "session_control";

/**
 * Who the input came from: `"user"` for a person (typed in the TUI, sent by an RPC client, or a person's answer
 * delivered through the extension API); `"agent"` for input an extension, tool, subagent or the session itself sends.
 */
export type InputAttribution = "user" | "agent";

/** Fired when user input is received, before agent processing */
export interface InputEvent {
	type: "input";
	/** Correlates this input with its eventual disposition within the session. */
	inputId: string;
	/** The input text */
	text: string;
	/** Attached images, if any */
	images?: ImageContent[];
	/** Where the input came from */
	source: InputSource;
	/** Whether a person or an agent sent the input; `source` says only which channel it arrived on. */
	attribution: InputAttribution;
	/** How the input will be delivered during streaming, or undefined when idle */
	streamingBehavior?: "steer" | "followUp";
	/**
	 * Set when the input is a thread call from another session: its chain hop count (decision K8). A thread call this
	 * session sends next carries one more.
	 */
	chainCount?: number;
}

/** Fired after interception and admission determine ownership of an input. */
export interface InputDispositionEvent {
	type: "input_disposition";
	/** Matches the originating InputEvent. */
	inputId: string;
	disposition: "handled" | "queued" | "started" | "rejected";
}

/** Result from input event handler */
export type InputEventResult =
	| { action: "continue" }
	| { action: "transform"; text: string; images?: ImageContent[] }
	| { action: "handled" };

// ============================================================================
// Tool Events
// ============================================================================

interface ToolCallEventBase {
	type: "tool_call";
	/**
	 * The call's id. For calls another tool made (with `parentToolCallId` set), pi assigns
	 * `<parent id>/<n>`; such ids never appear as tool calls or tool results in the transcript, only
	 * in the parent result's `nestedCalls` record.
	 */
	toolCallId: string;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
}

export interface BashToolCallEvent extends ToolCallEventBase {
	toolName: "bash";
	input: BashToolInput;
}

export interface PowerShellToolCallEvent extends ToolCallEventBase {
	toolName: "powershell";
	input: PowerShellToolInput;
}

export interface ReadToolCallEvent extends ToolCallEventBase {
	toolName: "read";
	input: ReadToolInput;
}

export interface EditToolCallEvent extends ToolCallEventBase {
	toolName: "edit";
	input: EditToolInput;
}

export interface WriteToolCallEvent extends ToolCallEventBase {
	toolName: "write";
	input: WriteToolInput;
}

export interface GrepToolCallEvent extends ToolCallEventBase {
	toolName: "grep";
	input: GrepToolInput;
}

export interface FindToolCallEvent extends ToolCallEventBase {
	toolName: "find";
	input: FindToolInput;
}

export interface LsToolCallEvent extends ToolCallEventBase {
	toolName: "ls";
	input: LsToolInput;
}

export interface CustomToolCallEvent extends ToolCallEventBase {
	toolName: string;
	input: Record<string, unknown>;
}

/**
 * Fired before a tool executes. Can block.
 *
 * `event.input` is mutable. Mutate it in place to patch tool arguments before execution.
 * Later `tool_call` handlers see earlier mutations. No re-validation is performed after mutation.
 */
export type ToolCallEvent =
	| BashToolCallEvent
	| PowerShellToolCallEvent
	| PowerShellToolCallEvent
	| ReadToolCallEvent
	| EditToolCallEvent
	| WriteToolCallEvent
	| GrepToolCallEvent
	| FindToolCallEvent
	| LsToolCallEvent
	| CustomToolCallEvent;

/**
 * Fired once for each call about to run, before the tool executes: after its whole `tool_call` chain let it run, or at
 * once when no `tool_call` handler is registered. `input` is a deep copy of the arguments the tool runs with, after the
 * handlers' changes (a handler may have redirected a path). Observe only: what a handler returns or changes here does
 * not reach the call. Not fired for a blocked call. The call waits for these handlers; the turn's abort ends that wait
 * and the call does not run.
 */
export interface ToolCallReadyEvent {
	type: "tool_call_ready";
	toolCallId: string;
	toolName: string;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
	input: Record<string, unknown>;
}

interface ToolResultEventBase {
	type: "tool_result";
	/** The call's id; `<parent id>/<n>` for nested calls, see `ToolCallEvent`. */
	toolCallId: string;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
	input: Record<string, unknown>;
	content: (TextContent | ImageContent)[];
	/**
	 * Machine-readable result for tools that declare an `outputSchema`. Handlers that redact
	 * `content` should also replace this; replacing `content` alone drops it.
	 */
	structuredContent?: JsonValue;
	isError: boolean;
	/** Usage from the tool execution itself, if available. */
	usage?: Usage;
}

export interface BashToolResultEvent extends ToolResultEventBase {
	toolName: "bash";
	details: BashToolDetails | undefined;
}

export interface PowerShellToolResultEvent extends ToolResultEventBase {
	toolName: "powershell";
	details: PowerShellToolDetails | undefined;
}

export interface ReadToolResultEvent extends ToolResultEventBase {
	toolName: "read";
	details: ReadToolDetails | undefined;
}

export interface EditToolResultEvent extends ToolResultEventBase {
	toolName: "edit";
	details: EditToolDetails | undefined;
}

export interface WriteToolResultEvent extends ToolResultEventBase {
	toolName: "write";
	details: undefined;
}

export interface GrepToolResultEvent extends ToolResultEventBase {
	toolName: "grep";
	details: GrepToolDetails | undefined;
}

export interface FindToolResultEvent extends ToolResultEventBase {
	toolName: "find";
	details: FindToolDetails | undefined;
}

export interface LsToolResultEvent extends ToolResultEventBase {
	toolName: "ls";
	details: LsToolDetails | undefined;
}

export interface CustomToolResultEvent extends ToolResultEventBase {
	toolName: string;
	details: unknown;
}

/** Fired after a tool executes. Can modify result. */
export type ToolResultEvent =
	| BashToolResultEvent
	| PowerShellToolResultEvent
	| PowerShellToolResultEvent
	| ReadToolResultEvent
	| EditToolResultEvent
	| WriteToolResultEvent
	| GrepToolResultEvent
	| FindToolResultEvent
	| LsToolResultEvent
	| CustomToolResultEvent;

// Type guards for ToolResultEvent
export function isBashToolResult(e: ToolResultEvent): e is BashToolResultEvent {
	return e.toolName === "bash";
}
export function isPowerShellToolResult(e: ToolResultEvent): e is PowerShellToolResultEvent {
	return e.toolName === "powershell";
}
export function isReadToolResult(e: ToolResultEvent): e is ReadToolResultEvent {
	return e.toolName === "read";
}
export function isEditToolResult(e: ToolResultEvent): e is EditToolResultEvent {
	return e.toolName === "edit";
}
export function isWriteToolResult(e: ToolResultEvent): e is WriteToolResultEvent {
	return e.toolName === "write";
}
export function isGrepToolResult(e: ToolResultEvent): e is GrepToolResultEvent {
	return e.toolName === "grep";
}
export function isFindToolResult(e: ToolResultEvent): e is FindToolResultEvent {
	return e.toolName === "find";
}
export function isLsToolResult(e: ToolResultEvent): e is LsToolResultEvent {
	return e.toolName === "ls";
}

/**
 * Type guard for narrowing ToolCallEvent by tool name.
 *
 * Built-in tools narrow automatically (no type params needed):
 * ```ts
 * if (isToolCallEventType("bash", event)) {
 *   event.input.command;  // string
 * }
 * ```
 *
 * Custom tools require explicit type parameters:
 * ```ts
 * if (isToolCallEventType<"my_tool", MyToolInput>("my_tool", event)) {
 *   event.input.action;  // typed
 * }
 * ```
 *
 * Note: Direct narrowing via `event.toolName === "bash"` doesn't work because
 * CustomToolCallEvent.toolName is `string` which overlaps with all literals.
 */
export function isToolCallEventType(toolName: "bash", event: ToolCallEvent): event is BashToolCallEvent;
export function isToolCallEventType(toolName: "powershell", event: ToolCallEvent): event is PowerShellToolCallEvent;
export function isToolCallEventType(toolName: "powershell", event: ToolCallEvent): event is PowerShellToolCallEvent;
export function isToolCallEventType(toolName: "read", event: ToolCallEvent): event is ReadToolCallEvent;
export function isToolCallEventType(toolName: "edit", event: ToolCallEvent): event is EditToolCallEvent;
export function isToolCallEventType(toolName: "write", event: ToolCallEvent): event is WriteToolCallEvent;
export function isToolCallEventType(toolName: "grep", event: ToolCallEvent): event is GrepToolCallEvent;
export function isToolCallEventType(toolName: "find", event: ToolCallEvent): event is FindToolCallEvent;
export function isToolCallEventType(toolName: "ls", event: ToolCallEvent): event is LsToolCallEvent;
export function isToolCallEventType<TName extends string, TInput extends Record<string, unknown>>(
	toolName: TName,
	event: ToolCallEvent,
): event is ToolCallEvent & { toolName: TName; input: TInput };
export function isToolCallEventType(toolName: string, event: ToolCallEvent): boolean {
	return event.toolName === toolName;
}

/** Union of all event types */
export type ExtensionEvent =
	| ProjectTrustEvent
	| ResourcesDiscoverEvent
	| McpServersChangeEvent
	| SessionEvent
	| ContextEvent
	| ContextWithSystemEvent
	| BeforeProviderRequestEvent
	| BeforeProviderHeadersEvent
	| AfterProviderResponseEvent
	| ProviderStreamEvent
	| BeforeAgentStartEvent
	| AgentStartEvent
	| AgentEndEvent
	| AgentBeforeSettleEvent
	| AgentSettledEvent
	| SessionControlWakeEvent
	| ExternalMessageAdmittedEvent
	| UIPromptStartEvent
	| UIPromptEndEvent
	| TurnStartEvent
	| TurnEndEvent
	| MessageStartEvent
	| MessageUpdateEvent
	| MessageEndEvent
	| ToolExecutionStartEvent
	| ToolExecutionUpdateEvent
	| ToolExecutionEndEvent
	| ModelSelectEvent
	| ProviderLoginStartEvent
	| SystemPromptChangeEvent
	| ThinkingLevelSelectEvent
	| ToolActivatedEvent
	| UserBashEvent
	| InputEvent
	| InputDispositionEvent
	| ToolCallEvent
	| ToolCallReadyEvent
	| ToolResultEvent;

// ============================================================================
// Event Results
// ============================================================================

export interface ContextEventResult {
	messages?: AgentMessage[];
}

export type TurnEndEventResult = BoundaryResult;
export type AgentBeforeSettleEventResult = BoundaryResult;

export type BeforeProviderRequestEventResult = unknown;

export interface ToolCallEventResult {
	/** Block tool execution. To modify arguments, mutate `event.input` in place instead. */
	block?: boolean;
	reason?: string;
	/**
	 * Hint that the agent should stop after the current tool batch when this call is blocked.
	 * Early termination only happens when every finalized tool result in the batch sets this to true.
	 */
	terminate?: boolean;
}

/** Result from user_bash event handler */
export type UserBashEventResult =
	| {
			/** Custom operations to use for execution */
			operations: BashOperations;
			result?: never;
	  }
	| {
			operations?: never;
			/** Full replacement: extension handled execution, use this result */
			result: BashResult;
	  };

/**
 * Changes a `tool_result` handler makes. Omitted fields stay as they are, except that replacing
 * `content` without returning `structuredContent` drops the structured content, because it may no
 * longer match. Return it along with `content` to keep it.
 */
export interface ToolResultEventResult {
	content?: (TextContent | ImageContent)[];
	details?: unknown;
	structuredContent?: JsonValue;
	isError?: boolean;
	usage?: Usage;
}

export interface MessageEndEventResult {
	/** Replace the finalized message. The replacement must keep the original message role. */
	message?: AgentMessage;
}

export interface BeforeAgentStartEventResult {
	message?: Pick<CustomMessage, "customType" | "content" | "display" | "details"> & {
		/** Insert before this turn's triggering prompt instead of appending after it. */
		placement?: "before-prompt";
	};
	/** Replace the complete system prompt for this turn. Later handlers observe this exact override. */
	systemPrompt?: string;
	/**
	 * Whether this handler's change to `systemPrompt` is the same in every session in the same working
	 * directory (`"stable"`; the base prompt names the cwd) or differs between sessions, turns or commits
	 * (`"volatile"`: memory, per-prompt hook output, per-session state). Defaults to `"stable"` for
	 * builtin extensions and `"volatile"` for every other extension. The prompt up to the first volatile
	 * change is sent as a separately cached prefix where the provider supports it (senpi#4447).
	 */
	systemPromptCache?: "stable" | "volatile";
	/** Exact render parts of a complete replacement, used only by preview accounting. */
	readonly systemPromptParts?: readonly DynamicSystemPromptPart[];
}

export interface SessionBeforeSwitchResult {
	cancel?: boolean;
}

export interface SessionBeforeForkResult {
	cancel?: boolean;
	skipConversationRestore?: boolean;
}

export interface SessionBeforeReloadResult {
	cancel?: boolean;
	/**
	 * Short human-readable reason shown by hosts when the reload is blocked.
	 * Prefer an actionable sentence ("2 subagents still running: a, b - wait or
	 * cancel them before reloading").
	 */
	reason?: string;
}

/** Outcome of probing the `session_before_reload` gate without reloading. */
export interface ReloadVetoDecision {
	cancelled: boolean;
	/** Human-readable veto reason forwarded from the cancelling extension. */
	reason?: string;
}

/** Result of a `session_compact_requested` handler. The first handler returning `compaction` serves the request. */
export interface SessionCompactRequestedResult {
	compaction?: CompactionResult;
}

export interface SessionBeforeCompactResult {
	cancel?: boolean;
	compaction?: CompactionResult;
	/**
	 * Optional structured cause when cancelling. Threaded into the
	 * `compaction_end` event's `rejectionCause` and reused for extension
	 * bookkeeping (circuit breaker, per-turn cap, etc.). Defaults to
	 * `"cancelled-by-extension"`.
	 */
	rejectionCause?: CompactionRejectionCause;
	/**
	 * Optional human-readable reason threaded into the `compaction_end` event's
	 * `errorMessage`. Prefer a short imperative sentence ("per-turn compaction
	 * cap reached", "circuit breaker cooling down (2s left)").
	 */
	reason?: string;
}

export interface SessionBeforeTreeResult {
	cancel?: boolean;
	summary?: {
		summary: string;
		details?: unknown;
		usage?: Usage;
	};
	/** Override custom instructions for summarization */
	customInstructions?: string;
	/** Override whether customInstructions replaces the default prompt */
	replaceInstructions?: boolean;
	/** Override label to attach to the branch summary entry */
	label?: string;
}

// ============================================================================
// Message and Entry Rendering
// ============================================================================

export interface MessageRenderOptions {
	expanded: boolean;
	/** Horizontal padding configured by the outputPad setting. */
	outputPad: number;
}

export interface MarkdownTransformContext {
	messageType: "user" | "assistant" | "assistant-thinking";
	isStreaming: boolean;
	availableWidth: number;
}

export type MarkdownTransformer = (markdown: string, context: MarkdownTransformContext) => string;

export interface EntryRenderOptions {
	expanded: boolean;
}

/** Figures one extension adds to the on-demand memory report, read only when a report is taken. */
export type MemoryReporter = () => Readonly<Record<string, number>>;

export type MessageRenderer<T = unknown> = (
	message: CustomMessage<T>,
	options: MessageRenderOptions,
	theme: Theme,
) => Component | undefined;

export type EntryRenderer<T = unknown> = (
	entry: CustomEntry<T>,
	options: EntryRenderOptions,
	theme: Theme,
) => Component | undefined;

export interface EntryRendererOptions<T = unknown> {
	/**
	 * Return true when `next` should replace `previous` in place instead of rendering as a
	 * second card. Only consulted when `previous` is the transcript card directly before
	 * `next` (nothing visible in between) and both carry this renderer's custom type.
	 */
	readonly replaces?: (previous: CustomEntry<T>, next: CustomEntry<T>) => boolean;
}

// ============================================================================
// Command Registration
// ============================================================================

export interface RegisteredCommand {
	name: string;
	sourceInfo: SourceInfo;
	description?: string;
	/** Compact usage hint shown alongside the command in compatible UIs. */
	argumentHint?: string;
	/**
	 * Whether picker Enter completes `/name ` and waits for input. Omitted means true when
	 * `argumentHint` is set; set `false` to submit on first Enter despite an optional-argument hint.
	 */
	requiresArguments?: boolean;
	getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

export interface ResolvedCommand extends RegisteredCommand {
	invocationName: string;
}

// ============================================================================
// Session identity (per-session facts an extension is loaded with)
// ============================================================================

/**
 * Engine-level visibility class of a session, chosen by whoever opened it
 * (`open_session.kind`). `worker` sessions are machine-driven work (a task child, a
 * team member) that clients do not list or mirror by default; every other session -
 * classic launches, interactive opens, and any open that omits the field - is
 * `interactive`.
 */
export type SessionKind = "interactive" | "worker";

/**
 * Opaque per-session labels the opener attached (`open_session.context`). The engine
 * never interprets them: they carry no auth, no model and no resource decision, and
 * exist so ONE host with ONE extension set can let an extension recognize the session
 * it was loaded for.
 */
export type SessionContext = Readonly<Record<string, string>>;

/** What a session opened without `context` sees - shared so no caller invents its own. */
export const EMPTY_SESSION_CONTEXT: SessionContext = Object.freeze({});

/**
 * Where an extension generation runs, set by the host that builds its runtime: `"fused"` (one process is both the agent
 * loop and tool execution), `"hand"` (the tool side of a split-local session, whose loop runs elsewhere on the same
 * machine and runs the loop-side handlers), or `"hosted-hand"` (the tool side of a hosted session: the loop runs
 * remotely and this machine is the extensions' home, so their loop-side handlers run here too).
 */
export type ExtensionPlacement = "fused" | "hand" | "hosted-hand";

/** What `ExtensionContext.session` reports about the session a handler runs for. */
export interface ExtensionSessionFacts {
	/** The session's grants verbatim; `undefined` is unrestricted. A fresh copy per read. */
	readonly grants: ReadonlySet<string> | undefined;
}

/** The per-session facts an extension factory may branch on at registration time. */
export interface ExtensionSessionProfile {
	readonly sessionKind: SessionKind;
	readonly sessionContext: SessionContext;
	/** Where this extension generation runs; decides which `runs` declarations it registers. */
	readonly placement: ExtensionPlacement;
}

/** The profile a classic launch (and any caller that names none) loads extensions with. */
export const DEFAULT_EXTENSION_SESSION_PROFILE: ExtensionSessionProfile = Object.freeze({
	sessionKind: "interactive",
	sessionContext: EMPTY_SESSION_CONTEXT,
	placement: "fused",
});

// ============================================================================
// Extension API
// ============================================================================

/** Handler function type for events */
// biome-ignore lint/suspicious/noConfusingVoidType: void allows bare return statements
export type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionContext) => Promise<R | void> | R | void;

/**
 * ExtensionAPI passed to extension factory functions.
 */
export interface ExtensionAPI {
	/** Durable engine custody and generation-fenced child/workflow reporting. */
	readonly lifecycle: LifecycleApi;
	// =========================================================================
	// Session Context
	// =========================================================================

	/** Absolute cwd of the session this extension instance was loaded for. */
	readonly cwd: string;
	/**
	 * Visibility class of the session this extension instance was loaded for
	 * (`open_session.kind`). `interactive` for classic launches and every open that
	 * omits the field.
	 */
	readonly sessionKind: SessionKind;
	/**
	 * Opaque labels the opener attached to this session (`open_session.context`), or
	 * `{}` when it attached none. One extension set can therefore serve every session
	 * of a shared host and still gate itself per session.
	 */
	readonly sessionContext: SessionContext;
	/**
	 * Where this extension instance runs (`"fused"`, `"hand"` or `"hosted-hand"`), fixed for its life, so a factory can
	 * compose by placement before it registers anything. A `"hand"` generation does not register handlers declared
	 * `runs: "brain"`; `"fused"` and `"hosted-hand"` register every handler.
	 */
	readonly placement: ExtensionPlacement;
	/**
	 * The engine this extension is running in: the namespace the loader serves for `@code-yeongyu/senpi`. An extension
	 * that needs the running engine's exports reads them here instead of importing that specifier, because on some
	 * runtimes its own import evaluates a second copy of the engine (omo#12965). Read-only; it adds no authority.
	 */
	readonly engine: typeof EngineNamespace;

	// =========================================================================
	// Event Subscription
	// =========================================================================

	on(event: "project_trust", handler: ProjectTrustHandler, options?: HandlerRegistrationOptions): () => void;
	on(
		event: "resources_discover",
		handler: ExtensionHandler<ResourcesDiscoverEvent, ResourcesDiscoverResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_start",
		handler: ExtensionHandler<SessionStartEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "held_wakes_released",
		handler: ExtensionHandler<HeldWakesReleasedEvent, HeldWakesReleasedEventResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_hold_changed",
		handler: ExtensionHandler<SessionHoldChangedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_info_changed",
		handler: ExtensionHandler<SessionInfoChangedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_parked",
		handler: ExtensionHandler<SessionParkedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_resumed",
		handler: ExtensionHandler<SessionResumedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_before_switch",
		handler: ExtensionHandler<SessionBeforeSwitchEvent, SessionBeforeSwitchResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_before_fork",
		handler: ExtensionHandler<SessionBeforeForkEvent, SessionBeforeForkResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_before_reload",
		handler: ExtensionHandler<SessionBeforeReloadEvent, SessionBeforeReloadResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_before_compact",
		handler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_compact",
		handler: ExtensionHandler<SessionCompactEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_compact_failed",
		handler: ExtensionHandler<SessionCompactFailedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_shutdown",
		handler: ExtensionHandler<SessionShutdownEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "mcp_servers_change",
		handler: ExtensionHandler<McpServersChangeEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_abort",
		handler: ExtensionHandler<SessionAbortEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_extensions_removed",
		handler: ExtensionHandler<SessionExtensionsRemovedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_move_export",
		handler: ExtensionHandler<SessionMoveExportEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_move_import",
		handler: ExtensionHandler<SessionMoveImportEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_compact_requested",
		handler: ExtensionHandler<SessionCompactRequestedEvent, SessionCompactRequestedResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_stop",
		handler: ExtensionHandler<SessionStopEvent, SessionStopResult | undefined>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_before_tree",
		handler: ExtensionHandler<SessionBeforeTreeEvent, SessionBeforeTreeResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_tree",
		handler: ExtensionHandler<SessionTreeEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "context",
		handler: ExtensionHandler<ContextEvent, ContextEventResult>,
		options?: ContextHandlerOptions,
	): () => void;
	on(
		event: "context_with_system",
		handler: ExtensionHandler<ContextWithSystemEvent, ContextEventResult>,
		options?: ContextHandlerOptions,
	): () => void;
	on(
		event: "before_provider_request",
		handler: ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>,
		options?: ProviderHookOptions,
	): () => void;
	on(
		event: "before_provider_headers",
		handler: ExtensionHandler<BeforeProviderHeadersEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "after_provider_response",
		handler: ExtensionHandler<AfterProviderResponseEvent>,
		options?: ProviderHookOptions,
	): () => void;
	on(
		event: "provider_stream_event",
		handler: ExtensionHandler<ProviderStreamEvent>,
		options?: ProviderHookOptions,
	): () => void;
	on(
		event: "before_agent_start",
		handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>,
		options?: BeforeAgentStartHandlerOptions,
	): () => void;
	on(
		event: "agent_start",
		handler: ExtensionHandler<AgentStartEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(event: "agent_end", handler: ExtensionHandler<AgentEndEvent>, options?: HandlerRegistrationOptions): () => void;
	on(
		event: "agent_before_settle",
		handler: ExtensionHandler<AgentBeforeSettleEvent, AgentBeforeSettleEventResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "agent_settled",
		handler: ExtensionHandler<AgentSettledEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "session_control_wake",
		handler: ExtensionHandler<SessionControlWakeEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "external_message_admitted",
		handler: ExtensionHandler<ExternalMessageAdmittedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "ui_prompt_start",
		handler: ExtensionHandler<UIPromptStartEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "ui_prompt_end",
		handler: ExtensionHandler<UIPromptEndEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(event: "turn_start", handler: ExtensionHandler<TurnStartEvent>, options?: HandlerRegistrationOptions): () => void;
	on(
		event: "turn_end",
		handler: ExtensionHandler<TurnEndEvent, TurnEndEventResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "message_start",
		handler: ExtensionHandler<MessageStartEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "message_update",
		handler: ExtensionHandler<MessageUpdateEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "message_end",
		handler: ExtensionHandler<MessageEndEvent, MessageEndEventResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "tool_execution_start",
		handler: ExtensionHandler<ToolExecutionStartEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "tool_execution_update",
		handler: ExtensionHandler<ToolExecutionUpdateEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "tool_execution_end",
		handler: ExtensionHandler<ToolExecutionEndEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "model_select",
		handler: ExtensionHandler<ModelSelectEvent, ModelSelectEventResult>,
		options?: SystemPromptHandlerOptions,
	): () => void;
	on(
		event: "provider_login_start",
		handler: ExtensionHandler<ProviderLoginStartEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "system_prompt_change",
		handler: ExtensionHandler<SystemPromptChangeEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "thinking_level_select",
		handler: ExtensionHandler<ThinkingLevelSelectEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "tool_activated",
		handler: ExtensionHandler<ToolActivatedEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "tool_call",
		handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>,
		options?: ToolHookOptions,
	): () => void;
	on(
		event: "tool_call_ready",
		handler: ExtensionHandler<ToolCallReadyEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "tool_result",
		handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>,
		options?: ToolHookOptions,
	): () => void;
	on(
		event: "user_bash",
		handler: ExtensionHandler<UserBashEvent, UserBashEventResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "input",
		handler: ExtensionHandler<InputEvent, InputEventResult>,
		options?: HandlerRegistrationOptions,
	): () => void;
	on(
		event: "input_disposition",
		handler: ExtensionHandler<InputDispositionEvent>,
		options?: HandlerRegistrationOptions,
	): () => void;

	// =========================================================================
	// Tool Registration
	// =========================================================================

	/** Register a tool that the LLM can call. */
	registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	): void;

	/** Register migration guidance returned when an intentionally removed tool is called. */
	registerRemovedToolHint(name: string, hint: string): void;

	/**
	 * Provide this session's `EvalHandleHost` (the task/workpool owner implements it). Session-scoped:
	 * every extension loaded in the same session reads it back as `ctx.evalHandleHost`; the last
	 * provider wins, and a replaced or reloaded session starts without one.
	 */
	provideEvalHandleHost(host: EvalHandleHost): void;

	/**
	 * Register a callback that may activate a registered-but-inactive tool on demand.
	 * Called only when executeTool would otherwise fail with `inactive_tool`. Return
	 * true only after the tool has actually been activated; returning false preserves
	 * the `inactive_tool` error. Eligibility is owned by the registering extension so
	 * permission-denied, tombstoned, and capability-gated tools stay inactive.
	 */
	registerLazyToolActivator(activator: LazyToolActivator): void;

	/**
	 * Register a deny-wins filesystem policy for Senpi's built-in read, write,
	 * edit, ls, find, and grep tools. Factory-time only: the tools compose the
	 * policies when the session's runtime is built, so a policy registered later
	 * is refused (`applied: false`, with a warning) instead of silently ignored.
	 * `entryPruning: true` says this host applies `excludesEntry`.
	 */
	registerFilesystemPolicy(policy: FilesystemPolicy): FilesystemPolicyRegistration;

	/** Registers a file-backed module `ctx.offload(id, ...)` can run (see {@link ChildModuleRegistration}). */
	registerChildModule(registration: ChildModuleRegistration): void;

	/**
	 * Register an MCP server for this session, with the same config as an `mcpServers` entry in
	 * `mcp.json`. Servers registered while the extension loads connect on `session_start`; the
	 * extension that handles `mcp_servers_change` connects later registrations right away.
	 * Registering a name again replaces this extension's earlier registration. When several extensions
	 * register the same name, the declaration from the extension earliest in the session's extension
	 * order is kept, regardless of which registered first (see `getMcpServers` in docs/extensions.md
	 * for that order). The registration is not saved: register again on every load.
	 * Throws for invalid configs.
	 */
	registerMcpServer(name: string, config: McpServerDeclaration): void;
	/** Remove an MCP server this extension registered. */
	unregisterMcpServer(name: string): void;
	/** Every MCP server registered by extensions. For extensions that connect MCP servers. */
	getMcpServers(): RegisteredMcpServer[];

	// =========================================================================
	// Command, Shortcut, Flag Registration
	// =========================================================================

	/** Register a custom command. Submit any text (`sendUserMessage`) inside the handler: text sent after it returns is not held behind the user's input. */
	registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void;

	/** Register a keyboard shortcut. */
	registerShortcut(
		shortcut: KeyId,
		options: {
			description?: string;
			handler: (ctx: ExtensionContext) => Promise<void> | void;
		},
	): void;

	/**
	 * Register the operation layer of the device this session's tools run on. Read when a routed tool executes; only
	 * tools named in OMO_TOOLS_VIA_DAEMON use it (today: bash). One registration per session: a second one, from any
	 * extension, throws DeviceMachineConflictError naming the extension that registered first, so two extensions
	 * cannot silently fight over where commands run.
	 */
	registerDeviceMachine(machine: ToolMachine): void;

	/**
	 * Register the resolver for one secret reference prefix (`typevault://mail-otp/`), so a browser library in the
	 * eval kernel can fill a field by reference without the value reaching the model (senpi#7945). `resolve` gets the
	 * reference and the origin the browser reports for the field; it answers the value or a refusal code. The longest
	 * matching prefix wins; a prefix registered twice in the session throws `SecretResolverConflictError`. A resolver
	 * that throws, answers another shape or takes longer than 10 s is answered `unavailable`. A returned value is masked
	 * as `[secret]` in every later tool result, message, transcript entry and display of the session, except values
	 * shorter than 4 characters and the pixels of an image.
	 */
	registerSecretResolver(registration: SecretResolverRegistration): void;

	/** Register a CLI flag. */
	registerFlag(
		name: string,
		options:
			| {
					description?: string;
					type: "boolean";
					default?: boolean;
			  }
			| {
					description?: string;
					type: "string";
					default?: string;
			  },
	): void;

	/** Get the value of a registered CLI flag. */
	getFlag(name: string): boolean | string | undefined;

	/**
	 * The permission preset the permission system enforces for this session right now: the flag, then
	 * project and global settings (with the same untrusted-project handling), then the `full-access`
	 * default. A preset flag changed since the last tool call is applied first. `undefined` when the
	 * permission system is not running for the session, its setup failed, or the session is not bound yet.
	 */
	getPermissionPreset(): PermissionPresetName | undefined;

	/**
	 * Dialogs addressed to every client attached to this session, not only to the connection whose command is
	 * running: a prompt raised after that command returned (a background child's permission request a task runner
	 * forwards) still reaches someone who can answer. The first answer wins. Secret inputs stay with the raising
	 * connection. In the terminal UI they show like any dialog.
	 */
	sessionDialog: SessionDialogApi;

	/**
	 * Every subscription account's latest limit windows: the records `get_subscription_limits` serves, fed by
	 * the engine's usage poll and by turns (senpi#3684). An account nothing has reported for is absent.
	 */
	getSubscriptionLimits(): readonly AccountLimits[];

	/** Called each time an account's limits are reported; returns the unsubscribe. */
	onSubscriptionLimits(listener: (limits: AccountLimits) => void): () => void;

	// =========================================================================
	// Message Rendering
	// =========================================================================

	/** Register a custom renderer for CustomMessageEntry. */
	registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void;

	/** Register a transformer for user and assistant Markdown before Pi renders it in the interactive transcript. */
	registerMarkdownTransformer(transformer: MarkdownTransformer): void;

	/**
	 * Contribute figures to the on-demand memory report (`SENPI_MEMORY_REPORT=1`): the report carries
	 * `reporter()`'s numbers under `name`. Called only when a report is taken, never on a timer.
	 * Throws for a name the report reserves (`main`, `kernels`, `residentStore`, ...).
	 */
	registerMemoryReporter(name: string, reporter: MemoryReporter): void;

	/** Register a custom renderer for CustomEntry. Custom entries do not participate in LLM context. */
	registerEntryRenderer<T = unknown>(
		customType: string,
		renderer: EntryRenderer<T>,
		options?: EntryRendererOptions<T>,
	): void;

	/** Register a compact read classifier; removed on unregister, failed load, or runtime invalidation. */
	registerReadClassifier(classifier: ReadClassifier): () => void;

	/**
	 * Serve `monitor` rpc targets on another device (`<device>/<session>`, `<device>/*`). The latest registration
	 * wins; removed on unregister, failed load, or runtime invalidation. Without one, such a target is refused.
	 */
	registerRpcRemoteSource(source: RpcRemoteSource): () => void;

	// =========================================================================
	// Actions
	// =========================================================================

	/**
	 * Send a custom message to the session. With `items` the message is an itemized batch (senpi#3811): if a live
	 * hold applies to any item it is stored as one notice per item, otherwise it is delivered as one message, and the
	 * call answers one receipt per item once each item is in durable custody. `undefined` (a host without item custody)
	 * and `void` (an implementation of this API that predates `items`, such as a test double) both mean no receipts;
	 * admitting `void` keeps every single-signature `sendMessage(...): void` implementation assignable.
	 */
	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options: SendMessageOptions & { items: readonly SendMessageItem[] },
		// biome-ignore lint/suspicious/noConfusingVoidType: void keeps single-signature `sendMessage(...): void` implementations assignable; it means no receipts
	): Promise<readonly SendMessageReceipt[] | undefined> | void;
	sendMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: SendMessageOptions,
	): void;

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 * Set expandPromptTemplates to dispatch extension commands and expand skill commands and prompt templates.
	 * From a command handler, send before the handler returns: text sent after it returned is not held behind the user's input.
	 * Set ahead to queue the message before the input already waiting (an answer the agent asked for, senpi#3785).
	 */
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean; ahead?: boolean },
	): void;

	/**
	 * True on a hand whose agent loop runs on another machine (brain/hand split): `sendMessage` and `sendUserMessage`
	 * from background work reach that loop as durable wakes, and the loop applies its own delivery guards (its mode, its
	 * model). A notifier that waits for `session_start` before it notifies notifies here without one.
	 */
	isLoopRemote(): boolean;

	/** Append a custom entry to the session for state persistence (not sent to LLM). */
	appendEntry<T = unknown>(customType: string, data?: T, options?: AppendEntryOptions): void;

	// =========================================================================
	// Session Metadata
	// =========================================================================

	/** Set the session display name (shown in session selector). */
	setSessionName(name: string): void;

	/** Get the current session name, if set. */
	getSessionName(): string | undefined;

	/** Set or clear a label on an entry. Labels are user-defined markers for bookmarking/navigation. */
	setLabel(entryId: string, label: string | undefined): void;

	/** Execute a shell command. */
	exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;

	/**
	 * Redact text before an extension sends it off this machine: the same rules `/share` applies (#3524), with this
	 * machine's home path, account and host names plus any `extraLiterals`. Idempotent; `counts` is keyed by category.
	 */
	redactForUpload(text: string, options?: UploadRedactionOptions): UploadRedaction;

	/** The running senpi version. */
	readonly hostVersion: string;

	/**
	 * Execute an active tool through the same validation, tool_call, permission, and
	 * tool_result pipeline used by model-dispatched tool calls.
	 */
	executeTool<TDetails = unknown>(
		toolName: string,
		params: unknown,
		options?: ExecuteToolOptions<TDetails>,
	): Promise<ExecuteToolResult<TDetails>>;

	/** Get the names of the active tools, which are the tools declared to the model. */
	getActiveTools(): string[];

	/**
	 * Arm the session's tool barrier (senpi#3717): until `releaseToolBarrier(id)`, the end of the turn it
	 * belongs to, or `deadlineMs`, tools not declared `workspaceEffect: "read"` wait before they run.
	 * Armed while idle, it belongs to the next turn.
	 */
	armToolBarrier(spec: ToolBarrierSpec): void;

	/** Open the barrier armed under `id`; false (a no-op) when no barrier with that id is armed. */
	releaseToolBarrier(id: string): boolean;

	/** Get all configured tools with parameter schema, prompt guidelines, exposure, and source metadata. */
	getAllTools(): ToolInfo[];

	/** Get a copy of the effective settings (global and project settings merged, with overrides). */
	getSettings(): Settings;

	/**
	 * Set the active tools by name. Unknown and `hidden` tools are ignored. Tools with `codemode` or
	 * `deferred` exposure stay callable from codemode scripts whether active or not.
	 * With `respectDefaultTools`, newly activated built-in tools must also be in the current
	 * `defaultTools` setting when the session uses that setting for tool selection.
	 */
	setActiveTools: SetActiveToolsHandler;

	/** Get available slash commands in the current session. */
	getCommands(): SlashCommandInfo[];

	// =========================================================================
	// Model and Thinking Level
	// =========================================================================

	/**
	 * Set the model for the current session without changing the configured default for new sessions.
	 * Returns false if authentication is not configured for the model's provider.
	 */
	setModel(model: Model<any>): Promise<boolean>;

	/** Get current thinking level. */
	getThinkingLevel(): ThinkingLevel;

	/**
	 * Set the thinking level (clamped to model capabilities) for the current session without changing the configured default
	 * for new sessions.
	 */
	setThinkingLevel(level: ThinkingLevel): void;

	/**
	 * Set the model for this session only, leaving the user's persisted default
	 * model untouched. Returns false if no API key is available.
	 */
	setSessionModel(model: Model<any>): Promise<boolean>;

	/** Set thinking level for this session only (clamped), leaving the persisted default untouched. */
	setSessionThinkingLevel(level: ThinkingLevel): void;

	/**
	 * Mark this session as running in fast mode so the host can surface it (the TUI
	 * footer stamps a ⚡ on the model label). Session-scoped and never persisted.
	 *
	 * Purely an indicator: it does not add `service_tier` to any request. An extension
	 * that wants the priority tier on the wire still returns it from
	 * `before_provider_request`.
	 */
	setSessionFastMode(enabled: boolean): void;

	// =========================================================================
	// Provider Registration
	// =========================================================================

	/**
	 * Register or override a model provider.
	 *
	 * If `models` is provided: replaces all existing models for this provider.
	 * If only `baseUrl` is provided: overrides the URL for existing models, unless the user's
	 * models.json sets a `baseUrl` for this provider or model, which always wins.
	 * If `oauth` is provided: registers OAuth provider for /login support.
	 * If `streamSimple` is provided: registers a custom API stream handler. It must send each
	 * request to `model.baseUrl`: when models.json sets a `baseUrl`, every model of the provider
	 * carries it.
	 *
	 * During initial extension load this call is queued and applied once the
	 * runner has bound its context. After that it takes effect immediately, so
	 * it is safe to call from command handlers or event callbacks without
	 * requiring a `/reload`.
	 *
	 * @example
	 * // Register a new provider with custom models
	 * pi.registerProvider("my-proxy", {
	 *   baseUrl: "https://proxy.example.com",
	 *   apiKey: "$PROXY_API_KEY",
	 *   api: "anthropic-messages",
	 *   models: [
	 *     {
	 *       id: "claude-sonnet-4-20250514",
	 *       name: "Claude 4 Sonnet (proxy)",
	 *       reasoning: false,
	 *       input: ["text", "image"],
	 *       cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	 *       contextWindow: 200000,
	 *       maxTokens: 16384
	 *     }
	 *   ]
	 * });
	 *
	 * @example
	 * // Override baseUrl for an existing provider (a models.json baseUrl still wins)
	 * pi.registerProvider("anthropic", {
	 *   baseUrl: "https://proxy.example.com"
	 * });
	 *
	 * @example
	 * // Register provider with OAuth support
	 * pi.registerProvider("corporate-ai", {
	 *   baseUrl: "https://ai.corp.com",
	 *   api: "openai-responses",
	 *   models: [...],
	 *   oauth: {
	 *     name: "Corporate AI (SSO)",
	 *     async login(callbacks) { ... },
	 *     async refreshToken(credentials) { ... },
	 *     getApiKey(credentials) { return credentials.access; }
	 *   }
	 * });
	 */
	registerProvider(provider: Provider): void;
	registerProvider(name: string, config: ProviderConfig): void;

	/**
	 * Unregister a previously registered provider.
	 *
	 * Removes all models belonging to the named provider and restores any
	 * built-in models that were overridden by it. Has no effect if the provider
	 * is not currently registered.
	 *
	 * Like `registerProvider`, this takes effect immediately when called after
	 * the initial load phase.
	 *
	 * @example
	 * pi.unregisterProvider("my-proxy");
	 */
	unregisterProvider(name: string): void;

	/**
	 * Exchange structured extension-owned data with RPC clients.
	 *
	 * `emit` is fire-and-forget server -> client delivery. `handle` registers a
	 * client -> extension request handler owned by this extension generation; `options.observe` also lets
	 * `read_extension_state` reach it as a side-effect-free read (senpi#7107).
	 */
	rpc: {
		emit(name: string, data: unknown): void;
		handle(name: string, handler: ExtensionRpcRequestHandler, options?: ExtensionRpcHandleOptions): void;
	};

	/**
	 * Register a virtual model: a selectable catalog entry that routes each request to a physical
	 * model. The selection (`ctx.model`, `model_change` entries) names the virtual model; assistant
	 * messages record the physical model and thinking level the router picked.
	 *
	 * `provider` may be any provider id, including one with physical models, and may list several
	 * virtual models. Registering the same provider and id again replaces the virtual model. See
	 * docs/virtual-models.md.
	 */
	registerVirtualModel<TState = unknown>(model: ExtensionVirtualModel<TState>): void;

	/** Remove a virtual model registered with `registerVirtualModel()`. */
	unregisterVirtualModel(provider: string, id: string): void;

	/** Shared event bus for extension communication. */
	events: EventBus;

	/** Session control: external-message admission, its ledger, the durable header and the control endpoint. */
	readonly session: SessionControlActions;
}

export type {
	ExtensionRpcHandleOptions,
	ExtensionRpcObserveScope,
	ExtensionRpcRequestContext,
	ExtensionRpcRequestHandler,
} from "./rpc-context.ts";

// ============================================================================
// Provider Registration Types
// ============================================================================

/** Virtual model registered via pi.registerVirtualModel(). */
export interface ExtensionVirtualModel<TState = unknown> extends Omit<VirtualModelDefinition<TState>, "route"> {
	/** Like `VirtualModelDefinition.route`, with an extension context. */
	route(request: ModelRouteRequest<TState>, ctx: ExtensionContext): ModelRoute<TState> | Promise<ModelRoute<TState>>;
}

/** Configuration for registering a provider via pi.registerProvider(). */
export interface ProviderConfig {
	/** Display name for the provider in UI. */
	name?: string;
	/**
	 * Base URL for the API endpoint. Required when defining models. A models.json `baseUrl` for this
	 * provider (or a models.json `models[i].baseUrl`) takes precedence over it and over model-level
	 * `baseUrl` values declared here, for every model of the provider. `streamSimple`, `images` and
	 * `classifiers` must therefore send each request to `model.baseUrl`, not to this value.
	 */
	baseUrl?: string;
	/** API key literal, env interpolation ($ENV_VAR or ${ENV_VAR}), or leading !command. Required when defining models (unless oauth provided). */
	apiKey?: string;
	/** API type. Required at provider or model level when defining models. */
	api?: Api;
	/**
	 * Optional streamSimple handler for custom APIs.
	 * The context is a normalized transcript: read the prompt and tools from its system messages
	 * (`getCurrentSystemPrompt(context.messages)`, `getCurrentTools(context.messages)`).
	 * Implementations must invoke `options.onPayload` before sending the provider request and use any
	 * returned replacement payload. They must invoke `options.onResponse` after receiving the response
	 * and before consuming its body, matching built-in providers. Implementations may invoke
	 * `options.onProviderStreamEvent(data, model)` with parsed stream events before normalization.
	 * Event data is adapter-owned and must be treated as read-only.
	 */
	streamSimple?: (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream;
	/** Image-generation implementations keyed by image API. */
	images?: Partial<Record<ImageApi, ProviderImages>>;
	/** Classifier implementations keyed by classifier API. */
	classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;
	/** Custom headers to include in requests. */
	headers?: Record<string, string>;
	/** Custom fields merged into provider request bodies. */
	extraBody?: Record<string, unknown>;
	/** If true, adds Authorization: Bearer header with the resolved API key. */
	authHeader?: boolean;
	/** Models to register. If provided, replaces all existing models for this provider. */
	models?: ProviderModelConfig[];
	/**
	 * Refresh this provider's model list. The returned list replaces extension-provided models.
	 * Use context.publish({ persist: entry }) when the catalog should persist across sessions.
	 */
	refreshModels?(context: RefreshModelsContext): Promise<ProviderModelConfig[]>;
	/**
	 * Ambient api-key auth resolved from a shared cloud credential chain (Google
	 * ADC, AWS env) rather than a credential configured for this provider. The
	 * provider counts as configured only while `resolve` yields a result, and the
	 * ambient marker keeps it from outranking a provider the user configured when
	 * the automatic default model is chosen (senpi#2327). Ignored when `apiKey` or
	 * credential headers already supply auth.
	 */
	ambientAuth?: {
		/** Display name, e.g. "Google Cloud credentials". */
		name?: string;
		/**
		 * Resolve from the ambient chain. `undefined` means the chain currently
		 * supplies no credential, so the provider stays unavailable. A returned
		 * result should carry `ambient: true`.
		 */
		resolve(input: {
			ctx: AuthContext;
			signal: AbortSignal;
			/** Read-only env of another provider's stored credential; routing metadata only, never keys. */
			storedProviderEnv?(providerId: string): Promise<Record<string, string> | undefined>;
		}): Promise<AuthResult | undefined>;
	};
	/** OAuth provider for /login support. The `id` is set automatically from the provider name. */
	oauth?: {
		/** Display name for the provider in login UI. */
		name: string;
		/** Whether access through this auth method is backed by a provider subscription. */
		isSubscription?: boolean;
		/** @deprecated Retained for source compatibility; canonical auth flows ignore it. */
		usesCallbackServer?: boolean;
		/** Run the login flow, return credentials to persist. */
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
		/** Refresh expired credentials, return updated credentials to persist. */
		refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials>;
		/** Convert credentials to API key string for the provider. */
		getApiKey(credentials: OAuthCredentials): string;
		/** Legacy synchronous credential-dependent model projection. */
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
	/**
	 * Deterministic usability gate for implicit fallback expansion. Return `false`
	 * while this lane is guaranteed to refuse unattended execution (for example an
	 * unacknowledged approval gate); the provider stays registered and explicitly
	 * selectable, but bare-family fallback expansion skips it. Re-evaluated on
	 * every expansion, so a settings change takes effect without re-registration.
	 */
	fallbackEligible?(): boolean;
	/**
	 * Set by a provider whose own lane chooses among the accounts stored for it (pin, session
	 * stickiness, per-account limits) and fails over between them. The generic credential pool then
	 * never wraps it: two layers choosing accounts pinned the lane's verdicts on slots the lane never
	 * used and blocked all of them (senpi#2081).
	 */
	ownsAccountSelection?: boolean;
	/**
	 * Capability flag: every request runs through a binary on this machine, under a login stored on this
	 * machine (for example a CLI driven as a subprocess), so the provider can only be served where that
	 * binary and login exist. Metadata only: nothing reads it yet, and selection and resolution ignore it.
	 */
	localOnly?: boolean;
}

interface ProviderModelConfigBase {
	/** Model ID. */
	id: string;
	/** Display name. */
	name: string;
	/** Canonical provider model ID reported in responses when this model is an alias. */
	upstreamModelId?: string;
	/** API type override for this model. */
	api?: string;
	/** API endpoint URL override for this model. */
	baseUrl?: string;
	/** Supported input types (`"video"` only for chat models that declare it). */
	input: ("text" | "image" | "video")[];
	/** Provider input limits and cache-safe image preprocessing metadata. */
	inputLimits?: AnyModel["inputLimits"];
	/** Per-million-token cost rates and optional request-wide input pricing tiers. */
	cost: AnyModel["cost"];
	/** Custom headers for this model. */
	headers?: Record<string, string>;
}

/** Chat model configuration. Omitted `type` is normalized to `"chat"`. */
export interface ProviderChatModelConfig extends ProviderModelConfigBase {
	type?: "chat";
	api?: Api;
	/** Whether the model supports extended thinking. */
	reasoning: boolean;
	/** Whether supported text-encoded tool calls should be recovered from assistant text. */
	recoverTextToolCalls?: boolean;
	/** Maps pi thinking levels to provider/model-specific values; null marks a level unsupported. */
	thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
	/** The model's own default thinking level, applied before the configured default (senpi#2196). */
	defaultThinkingLevel?: Model<Api>["defaultThinkingLevel"];
	/** Best-effort prompt cache lifetime in seconds per retention tier (catalog metadata). */
	promptCache?: Model<Api>["promptCache"];
	/** Maximum context window size in tokens. */
	contextWindow: number;
	/** Maximum output tokens. */
	maxTokens: number;
	/** Custom fields merged into request bodies after provider-level fields. */
	extraBody?: Record<string, unknown>;
	samplingParams?: Record<string, unknown>;
	/** OpenAI compatibility settings. */
	compat?: Model<Api>["compat"];
}

/** Image-generation model configuration. */
export interface ProviderImageModelConfig extends ProviderModelConfigBase {
	type: "image";
	api?: ImageApi;
	output: ("text" | "image")[];
}

/** Structured classifier model configuration. */
export interface ProviderClassifierModelConfig extends ProviderModelConfigBase {
	type: "classifier";
	api?: ClassifierApi;
	contextWindow: number;
}

/** Configuration for a model within a provider. */
export type ProviderModelConfig = ProviderChatModelConfig | ProviderImageModelConfig | ProviderClassifierModelConfig;

/** Extension factory function type. Supports both sync and async initialization. */
export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

export type InlineExtension =
	| ExtensionFactory
	| {
			/**
			 * Display name shown as `<inline:name>` in the startup Extensions list and errors. With
			 * `builtin`, the extension is named `builtin:name` in errors and diagnostics.
			 */
			name: string;
			factory: ExtensionFactory;
			/** Omit this extension from the startup Extensions list. */
			hidden?: boolean;
			/** Host-supplied default, controlled by enabledBuiltinExtensions/disabledBuiltinExtensions by name. */
			host?: boolean;
			/**
			 * Leave this extension out when another extension registers a tool, command, or flag with a
			 * name it registers during loading, instead of reporting a conflict. The CLI's built-in MCP,
			 * codemode, and tool search extensions use it, so for example an MCP extension that registers
			 * `/mcp` replaces the built-in MCP support. The factory still runs, so it should only register
			 * tools, commands, flags, and event handlers.
			 */
			replaceable?: boolean;
			/**
			 * Supply the code of the `builtin:<name>` extension instead of loading as an inline extension.
			 * `builtin:<name>` is an extension resource like a file: it loads by default, `pi config` lists
			 * it, `-builtin:<name>` in the `extensions` setting and `--no-extensions` disable it, and
			 * `-e builtin:<name>` loads it explicitly. It is hidden from the startup Extensions list and
			 * loads after project trust is resolved, so it cannot handle `project_trust`. The CLI's built-in
			 * extensions use it.
			 */
			builtin?: boolean;
	  };

// ============================================================================
// Loaded Extension Types
// ============================================================================

export interface RegisteredTool {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

export interface ExtensionFlag {
	name: string;
	description?: string;
	type: "boolean" | "string";
	default?: boolean | string;
	extensionPath: string;
}

export interface ExtensionShortcut {
	shortcut: KeyId;
	description?: string;
	handler: (ctx: ExtensionContext) => Promise<void> | void;
	extensionPath: string;
}

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

export interface SendMessageOptions {
	triggerTurn?: boolean;
	deliverAs?: "steer" | "followUp" | "nextTurn";
	/** A delivery ticket from `pi.lifecycle.obligations` (senpi#3864). */
	ticket?: string;
}

/** One wake inside an itemized `sendMessage` batch (senpi#3811 design 4.5). */
export interface SendMessageItem {
	readonly itemId: string;
	/** Producer label the held notice is counted under. */
	readonly producer: string;
	/** The run this item belongs to: a fence on that run holds the batch. */
	readonly runRef?: { readonly kind: "dag" | "task" | "workpool" | "team"; readonly id: string };
	/** This item's own payload, stored as its notice if the batch is held; defaults to the batch content. */
	readonly content?: CustomMessage["content"];
	/** This item's own details for its notice; the batch details are not copied into a per-item notice. */
	readonly details?: unknown;
}

/** Where an item of an itemized batch went: its own notice (`noticeId`) in the held batch's one notice entry, or the one message entry that carried it. */
export interface SendMessageReceipt {
	readonly itemId: string;
	readonly entryId: string;
	readonly disposition: "notice_persisted" | "message_persisted";
	readonly noticeId?: string;
}

export type SendMessageHandler = <T = unknown>(
	message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
	options?: SendMessageOptions,
) => void;

/** Admits an itemized batch and answers one receipt per item (senpi#3811 design 4.5); `undefined` when the
 * host has no item custody and delivered the batch as a plain message. */
export type SendItemizedMessageHandler = <T = unknown>(
	message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
	options: SendMessageOptions & { items: readonly SendMessageItem[] },
) => Promise<readonly SendMessageReceipt[] | undefined>;

export type SendUserMessageHandler = (
	content: string | (TextContent | ImageContent)[],
	options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean; ahead?: boolean },
) => void;

export interface AppendEntryOptions {
	/**
	 * Mark the entry as bookkeeping written at session start without any user action. A session file this
	 * process created that holds only setup entries and such bookkeeping is removed when the session closes
	 * without a conversation (senpi#3263). Leave it unset for anything a user created or anything billed.
	 */
	startupBookkeeping?: boolean;
}

export type AppendEntryHandler = <T = unknown>(customType: string, data?: T, options?: AppendEntryOptions) => void;

export type SetSessionNameHandler = (name: string) => void;

export type GetSessionNameHandler = () => string | undefined;

export type ExecuteToolUpdateCallback<T = unknown> = AgentToolUpdateCallback<T>;

export interface ExecuteToolOptions<TDetails = unknown> {
	/**
	 * The call's own abort signal: the call's RUN follows it alone, so a detached caller's work survives a
	 * later turn's abort (senpi#6679 review M2). The call's PERMISSION PROMPT runs under its union with the
	 * turn's signal: aborting the turn also ends an unanswered prompt even when this signal is unlinked (senpi#6679).
	 */
	signal?: AbortSignal;
	onUpdate?: ExecuteToolUpdateCallback<TDetails>;
	/**
	 * Opt in to lazy activation: when the tool is registered but inactive, registered
	 * activators may activate it instead of failing. Off by default so ordinary callers
	 * keep the `inactive_tool` contract; code-mode sets it because a cell names tools
	 * directly and cannot run tool_search first.
	 */
	activateInactiveTool?: boolean;
}

export type ExecuteToolResult<TDetails = unknown> = AgentToolResult<TDetails>;

export type ExecuteToolErrorCode = "unknown_tool" | "inactive_tool" | "invalid_params" | "blocked";

export class ExecuteToolError extends Error {
	readonly code: ExecuteToolErrorCode;
	readonly toolName: string;
	readonly activeTools: string[];

	constructor(code: ExecuteToolErrorCode, toolName: string, message: string, activeTools: string[]) {
		super(message);
		this.name = "ExecuteToolError";
		this.code = code;
		this.toolName = toolName;
		this.activeTools = activeTools;
	}
}

export type ExecuteToolHandler = <TDetails = unknown>(
	toolName: string,
	params: unknown,
	options?: ExecuteToolOptions<TDetails>,
) => Promise<ExecuteToolResult<TDetails>>;

export type LazyToolActivator = (toolName: string) => boolean;

export type RegisterLazyToolActivatorHandler = (activator: LazyToolActivator) => void;

export type GetActiveToolsHandler = () => string[];

/** Tool info with normalized exposure metadata and source metadata. */
export type ToolInfo = Pick<
	ToolDefinition,
	| "name"
	| "label"
	| "description"
	| "parameters"
	| "promptGuidelines"
	| "kernelPrelude"
	| "permissionParser"
	| "renderCall"
	| "renderResult"
> & {
	namespace?: ToolNamespace;
	annotations?: ToolAnnotations;
	sourceInfo: SourceInfo;
	exposure: ToolExposure;
	searchText?: string;
	searchKeywords: readonly string[];
	searchGroup?: string;
	allowLazyActivation: boolean;
	/**
	 * True while the session routes the tool through `eval` only (senpi#6886): it is withheld from the model's direct
	 * tool list and reached as `tool.<name>(...)` inside a cell. Absent when nothing withholds it.
	 */
	evalOnly?: true;
};

export type GetAllToolsHandler = () => ToolInfo[];

export type GetSettingsHandler = () => Settings;

export type GetCommandsHandler = () => SlashCommandInfo[];

export type SetActiveToolsHandler = (toolNames: string[], options?: { respectDefaultTools?: boolean }) => void;

export type RefreshToolsHandler = () => void;

export type RegisterRemovedToolHintHandler = (name: string, hint: string) => void;

export type SetModelHandler = (model: Model<any>, origin?: ModelChangeOrigin) => Promise<boolean>;

export type GetThinkingLevelHandler = () => ThinkingLevel;

export type SetThinkingLevelHandler = (level: ThinkingLevel) => void;

export type SetSessionFastModeHandler = (enabled: boolean) => void;

export type SetLabelHandler = (entryId: string, label: string | undefined) => void;

/**
 * Legacy provider-config registration queued during extension loading.
 *
 * `order` is a shared monotonic sequence across the legacy and native queues,
 * assigned when queued. Flushers replay entries in this order so mixed
 * legacy/native registrations keep last-registration-wins.
 */
export interface PendingProviderConfigRegistration {
	name: string;
	config: ProviderConfig;
	extensionPath: string;
	order: number;
}

/** Native pi-ai provider registration queued during extension loading. See PendingProviderConfigRegistration.order. */
export interface PendingNativeProviderRegistration {
	provider: Provider;
	extensionPath: string;
	order: number;
}

/** A queued pre-bind provider registration, tagged by kind, in original call order. */
export type PendingProviderRegistration =
	| ({ kind: "config" } & PendingProviderConfigRegistration)
	| ({ kind: "native" } & PendingNativeProviderRegistration);

/**
 * Shared state created by loader, used during registration and runtime.
 * Contains flag values (defaults set during registration, CLI values set after).
 */
export interface ExtensionRuntimeState {
	flagValues: Map<string, boolean | string>;
	/** `pi.registerSecretResolver` registrations, resolved through `ctx.resolveSecretForFill` (senpi#7945). */
	readonly secretResolvers: SecretResolvers;
	/** Backs `pi.isLoopRemote()`; a hand's runner with a wake route sets it (H3). */
	isLoopRemote: () => boolean;
	/** The device the session's tools run on, and the extension that registered it (registerDeviceMachine). */
	deviceMachine: { readonly machine: ToolMachine; readonly extensionPath: string } | undefined;
	/** Set once the built-in tools composed this runtime's filesystem policies; a later registration is refused. */
	filesystemPoliciesComposed?: boolean;
	/** Legacy provider-config registrations queued during extension loading, processed when runner binds. */
	pendingProviderRegistrations: PendingProviderConfigRegistration[];
	/** Native pi-ai provider registrations queued during extension loading, processed when runner binds. */
	pendingNativeProviderRegistrations: PendingNativeProviderRegistration[];
	/** Virtual model registrations queued during extension loading, processed when runner binds. */
	pendingVirtualModelRegistrations: Array<{ definition: VirtualModelDefinition; extensionPath: string }>;
	/** Servers registered with `pi.registerMcpServer()`. */
	mcpServers: McpServerRegistry;
	/** Create an extension context. Throws before the runner binds. */
	createContext: () => ExtensionContext;
	/** Throws when this extension instance is stale after runtime replacement. */
	assertActive: () => void;
	/** Marks this extension instance as stale after runtime replacement or reload. */
	invalidate: (message?: string) => void;
	/** Retain an event-bus subscription until this runtime is invalidated. */
	trackEventBusSubscription: (unsubscribe: () => void) => () => void;
	/**
	 * Register or unregister a provider.
	 *
	 * Before bindCore(): queues registrations / removes from queue.
	 * After bindCore(): calls ModelRegistry directly for immediate effect.
	 */
	registerProvider: (name: string, config: ProviderConfig, extensionPath?: string) => void;
	registerNativeProvider: (provider: Provider, extensionPath?: string) => void;
	unregisterProvider: (name: string, extensionPath?: string) => void;
	/** Forwards extension-registered migration guidance after the host binds actions. */
	registerRemovedToolHint: RegisterRemovedToolHintHandler;
	registerVirtualModel: (definition: VirtualModelDefinition, extensionPath?: string) => void;
	unregisterVirtualModel: (provider: string, id: string) => void;
	/** Awaits every `provider_login_start` handler. Resolves at once until a runner owns this runtime. */
	emitProviderLoginStart: (event: ProviderLoginStartEvent) => Promise<void>;
	/** The session's eval handle host, set by `pi.provideEvalHandleHost`; cleared when the runtime is invalidated. */
	evalHandleHost?: EvalHandleHost;
}

/**
 * Action implementations for pi.* API methods.
 * Provided to runner.initialize(), copied into the shared runtime.
 */
export interface ExtensionActions {
	lifecycle?: LifecycleApi;
	/**
	 * The session's resolved-secret scrub (senpi#7945): `ctx.resolveSecretForFill` adds every value to it, and the
	 * session scrubs every agent event with it. A host without one resolves nothing (`unavailable`).
	 */
	secretScrub?: FilledSecretScrub;
	sendMessage: SendMessageHandler;
	/** Hosts without itemized custody omit it: an itemized send is then delivered plainly and answers no receipts. */
	sendItemizedMessage?: SendItemizedMessageHandler;
	/** The runner passes the origin it captured when the extension called `sendUserMessage` (a person's answer is `person`). */
	sendUserMessage: (
		content: Parameters<SendUserMessageHandler>[0],
		options?: Parameters<SendUserMessageHandler>[1],
		inputOrigin?: InputOrigin,
	) => void;
	appendEntry: AppendEntryHandler;
	setSessionName: SetSessionNameHandler;
	getSessionName: GetSessionNameHandler;
	setLabel: SetLabelHandler;
	executeTool: ExecuteToolHandler;
	getActiveTools: GetActiveToolsHandler;
	getAllTools: GetAllToolsHandler;
	getSettings: GetSettingsHandler;
	setActiveTools: SetActiveToolsHandler;
	refreshTools: RefreshToolsHandler;
	registerRemovedToolHint: RegisterRemovedToolHintHandler;
	registerLazyToolActivator: RegisterLazyToolActivatorHandler;
	getCommands: GetCommandsHandler;
	setModel: SetModelHandler;
	getThinkingLevel: GetThinkingLevelHandler;
	setThinkingLevel: SetThinkingLevelHandler;
	setSessionModel: SetModelHandler;
	setSessionThinkingLevel: SetThinkingLevelHandler;
	setSessionFastMode: SetSessionFastModeHandler;
	/** Bound by `AgentSession`; a runtime bound without it keeps the pre-bind stub. */
	sessionControl?: SessionControlActions;
	/** Bound by `AgentSession` (senpi#3717); a runtime bound without them has no tool barrier. */
	armToolBarrier?: (spec: ToolBarrierSpec) => void;
	releaseToolBarrier?: (id: string) => boolean;
}

/**
 * Actions for ExtensionContext (ctx.* in event handlers).
 * Required by all modes.
 */
export interface ExtensionContextActions {
	/** Runs a registered child module through the session's tool dispatcher; absent where no session backs the runner. */
	offload?: (id: string, args: unknown, options?: OffloadOptions) => Promise<unknown>;
	getModel: () => Model<any> | undefined;
	getServiceTier: () => ServiceTier | undefined;
	/** Effective request tier (fast mode included). Defaults to `getServiceTier` when omitted. */
	getEffectiveServiceTier?: () => ServiceTier | undefined;
	getScopedModels: () => readonly ScopedModel[];
	getAgentDir?: () => string;
	getInstructionScope?: () => InstructionScope;
	isIdle: () => boolean;
	engineTurnsHeld?: () => boolean;
	noteHeldWake?: (source: string) => void;
	getPauseState?: () => { pauseSeq: number; holds: SessionHoldRecord[] };
	fenceRun?: (runRef: { kind: "dag" | "task" | "workpool" | "team"; id: string }) => void;
	releaseRunFence?: (runRef: { kind: "dag" | "task" | "workpool" | "team"; id: string }) => void;
	registerRunBackgroundJob?: (job: RunBackgroundJob) => () => void;
	/** Internal delivery for a human-settled builtin question, never exposed on ExtensionAPI. */
	questionInput?: () => void;
	isProjectTrusted: () => boolean;
	/** Backs `ctx.refreshProjectTrust()`; without it the context answers from `isProjectTrusted`. */
	refreshProjectTrust?: () => Promise<boolean>;
	getSignal: () => AbortSignal | undefined;
	abort: (source?: "user" | "system") => void;
	hasPendingMessages: () => boolean;
	hasQueuedPersonInput?: () => boolean;
	isCompacting: () => boolean;
	checkReloadVeto?: () => Promise<ReloadVetoDecision>;
	shutdown: () => void;
	getContextUsage: () => ContextUsage | undefined;
	getCompactionSettings: () => CompactionPreparation["settings"];
	getCompactionModel?: () => Model<Api> | undefined;
	getPromptCacheSafeWaitSeconds?: () => number | undefined;
	getPromptCacheGoalBackstopMaxSeconds?: () => number;
	onUserActivity?: (listener: (kind: UserActivityKind) => void) => () => void;
	getPromptCacheKeepAliveSettings?: () => {
		enabled: boolean;
		maxRequestsPerSession: number;
		maxCostUsdPerSession: number;
		marginSeconds: number;
	};
	getLookAtSettings: () => { enabled: boolean; models: string[] | undefined };
	getAskUserSettings?: () => { enabled: boolean; timeoutMinutes: number };
	getBrowserEngine?: () => BrowserEngine | undefined;
	getTelemetryPermitted?: () => boolean;
	getSessionEnv?: () => Readonly<Record<string, string>> | undefined;
	getSessionGrants?: () => ReadonlySet<string> | undefined;
	getDeviceFiles?: () => DeviceFiles;
	getImageSettings: () => { autoResize: boolean; blockImages: boolean };
	sessionSettings: ExtensionSessionSettings;
	compact: (options?: CompactOptions) => void;
	beginCompaction?: (options: BeginCompactionOptions) => AbortSignal | undefined;
	updateCompaction?: (options: UpdateCompactionOptions) => void;
	endCompaction?: (options: EndCompactionOptions) => void;
	getMessageRevision: () => number;
	applyCompaction: (precomputed: CompactionResult, options: ApplyCompactionOptions) => Promise<ApplyCompactionResult>;
	getSystemPrompt: () => string;
	getSystemPromptStablePrefix?: () => string | undefined;
	getLoadedHookSources: () => LoadedHookSources;
	getSystemPromptOptions?: () => BuildSystemPromptOptions;
	getPromptCachePrefixRequest?: (options?: PromptCachePrefixRequestOptions) => Promise<PromptCachePrefixResult>;
	/** Backs `ExtensionToolContext.executeTool()`. Without it, nested calls fail. */
	executeTool?: (
		callerId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	) => Promise<AgentToolCallOutcome>;
	/** Binds attribution when the host creates this particular tool invocation. */
	executeSessionTool?: (callerId: string) => ExecuteToolHandler;
	/** Tools this session makes callable from the current tool. */
	getCallableTools?: () => readonly AgentTool[];
	/** Backs `ExtensionToolContext.issuedByModel`. Without it, no call counts as issued by the model. */
	isModelIssuedToolCall?: (toolCallId: string) => boolean;
}

export interface LoadedHookSources {
	readonly cwd: string;
	readonly agentDir: string;
	readonly globalHooksPath: string;
	readonly projectHooksPath: string;
	readonly globalHookSourcePaths: readonly string[];
	readonly projectHookSourcePaths: readonly string[];
	readonly preSessionHookSourcePaths: readonly string[];
	readonly runtimeHookSourcePaths: readonly string[];
}

/**
 * Actions for ExtensionCommandContext (ctx.* in command handlers).
 * Bound by interactive, print, and RPC modes where extension commands are invokable.
 */
export interface ExtensionCommandContextActions {
	waitForIdle: () => Promise<void>;
	newSession: (options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}) => Promise<{ cancelled: boolean }>;
	fork: (
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	) => Promise<{ cancelled: boolean }>;
	navigateTree: (targetId: string, options?: ExtensionTreeNavigationOptions) => Promise<{ cancelled: boolean }>;
	editAssistantMessage: (
		entryId: string,
		text: string,
		options?: { summarize?: boolean; customInstructions?: string; expectedLeafId?: string },
	) => Promise<{ cancelled: boolean; unchanged?: boolean; entryId?: string }>;
	editUserMessage: ExtensionCommandContext["editUserMessage"];
	switchSession: (
		sessionPath: string,
		options?: { withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	) => Promise<{ cancelled: boolean }>;
	reload: () => Promise<void>;
}

/**
 * Full runtime = state + actions.
 * Created by loader with throwing action stubs, completed by runner.initialize().
 */
export interface ExtensionRuntime extends ExtensionRuntimeState, ExtensionActions {}

/** An MCP server registered with `pi.registerMcpServer()`, as `pi.getMcpServers()` lists it. */
export interface RegisteredMcpServer {
	name: string;
	config: McpServerDeclaration;
	/** Path of the extension that registered the server. */
	extensionPath: string;
}

/** A registration as the built-in MCP gateway reads it: the public shape plus the registering extension's cwd. */
export interface RegisteredMcpServerDeclaration extends RegisteredMcpServer {
	registrationCwd: string;
}

export interface Extension {
	path: string;
	resolvedPath: string;
	hidden?: boolean;
	/** See {@link InlineExtension}. */
	replaceable?: boolean;
	sourceInfo: SourceInfo;
	handlers: Map<string, HandlerFn[]>;
	/** `before_agent_start` handlers registered with `{ previewSafe: true }`. */
	previewSafeHandlers?: WeakSet<HandlerFn>;
	/** `before_agent_start` and `model_select` handlers registered with `{ policySafe: true }`. */
	policySafeHandlers?: WeakSet<HandlerFn>;
	/** `before_agent_start` handlers registered with `{ runLast: true }`. */
	runLastHandlers?: WeakSet<HandlerFn>;
	/** `context`/`context_with_system` handlers registered with `{ mutatesMessages: false }`. */
	nonMutatingContextHandlers?: WeakSet<HandlerFn>;
	/** The declared side of each handler registered with `{ runs }`; a handler that declared none has no entry. */
	handlerSides?: WeakMap<HandlerFn, ExtensionSide>;
	/** The declared providers of each provider hook registered with `{ providers }`; undeclared hooks have no entry. */
	handlerProviders?: WeakMap<HandlerFn, readonly ProviderId[]>;
	/** Only tool hooks with explicit name declarations have entries. */
	handlerTools?: WeakMap<HandlerFn, ReadonlySet<string>>;
	tools: Map<string, RegisteredTool>;
	/** Optional for compatibility with extension records created before child modules. */
	childModules?: Map<string, RegisteredChildModule>;
	/** Optional for compatibility with extension records created before this additive registry. */
	removedToolHints?: Map<string, string>;
	lazyToolActivators?: LazyToolActivator[];
	/** Optional for compatibility with extension records created before filesystem policies. */
	filesystemPolicies?: FilesystemPolicy[];
	messageRenderers: Map<string, MessageRenderer>;
	/** Optional for compatibility with extension records created before memory reporters. */
	memoryReporters?: Map<string, MemoryReporter>;
	markdownTransformer?: MarkdownTransformer;
	entryRenderers?: Map<string, EntryRenderer>;
	entryRendererOptions?: Map<string, EntryRendererOptions>;
	commands: Map<string, RegisteredCommand>;
	/** Optional for compatibility with extension records created before RPC requests. */
	rpcHandlers?: Map<string, ExtensionRpcRequestHandler>;
	/** The handlers registered as observable reads, by name, with their scope (senpi#7107). */
	rpcObserveScopes?: Map<string, ExtensionRpcObserveScope>;
	flags: Map<string, ExtensionFlag>;
	shortcuts: Map<KeyId, ExtensionShortcut>;
	mcpServers: Map<string, RegisteredMcpServerDeclaration>;
	registrationCwd: string;
}

/** Result of loading extensions. */
export interface LoadExtensionsResult {
	extensions: Extension[];
	errors: Array<{ path: string; error: string }>;
	warnings?: Array<{ path: string; warning: string }>;
	/** Shared runtime - actions are throwing stubs until runner.initialize() */
	runtime: ExtensionRuntime;
	/** Event bus shared by every API created for this extension generation. */
	eventBus?: EventBus;
}

// ============================================================================
// Extension Error
// ============================================================================

/**
 * Sentinel `extensionPath` used when the session runtime itself (not a loaded
 * extension) emits an error through the extension-error channel, e.g. failed
 * background session-title generation.
 */
export const RUNTIME_EXTENSION_PATH = "<runtime>";

export interface ExtensionError {
	extensionPath: string;
	event: string;
	error: string;
	/** Kept for programmatic listeners and the debug log; hosts never render it. */
	stack?: string;
	/** Present when the thrown value carried the user-facing contract (see `UserFacingError`). */
	userFacing?: UserFacingErrorInfo;
}

/** A second registerDeviceMachine in one session. */
export class DeviceMachineConflictError extends Error {
	readonly code = "device_machine_conflict" as const;
	readonly registeredBy: string;
	readonly attemptedBy: string;
	constructor(registeredBy: string, attemptedBy: string) {
		super(
			`registerDeviceMachine: extension "${attemptedBy}" tried to register a device machine, but extension "${registeredBy}" already registered one for this session`,
		);
		this.name = "DeviceMachineConflictError";
		this.registeredBy = registeredBy;
		this.attemptedBy = attemptedBy;
	}
}
