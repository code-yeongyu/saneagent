import type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionKernelTools,
	KernelPreludeContribution,
} from "@code-yeongyu/senpi";
import { type TSchema, type TUnsafe, Type } from "typebox";
import type { KernelMemoryReport } from "../bridge/memory-protocol.ts";
import type { HostToKernelMessage, KernelToHostMessage } from "../bridge/protocol.ts";
import type { QueuedWait } from "./queued-wait.ts";
import {
	DEFAULT_FOREGROUND_WINDOW_SECONDS,
	DEFAULT_HARD_LIMIT_SECONDS,
	DEFAULT_RUN_BUDGET_SECONDS,
	defaultCodemodeSettings,
} from "../config/settings.ts";
import type { KernelToolsCapability, KernelToolsDescribeResult } from "../kernels/js/kernel-tools-types.ts";
import type { TruncationMeta } from "../output/output-meta.ts";
import type { CellToolUpdateSink } from "./nested-tool-output.ts";

export const evalLanguageOrder = ["js", "py", "rb", "jl"] as const;
export type EvalLanguage = (typeof evalLanguageOrder)[number];
export type EnabledEvalLanguages = Readonly<Record<EvalLanguage, boolean>>;

export function enabledLanguageList(enabled: EnabledEvalLanguages): EvalLanguage[] {
	return evalLanguageOrder.filter((language) => enabled[language]);
}

/** The deadlines the schema teaches the model; every number comes from the resolved settings. */
export interface EvalDeadlineSeconds {
	readonly runBudgetSeconds: number;
	/** Effective interactive detach point: `cellTimeoutSeconds` capped by the foreground window. */
	readonly detachAfterSeconds: number;
	/** Longest a host tool call can hold an interactive call before it detaches anyway. */
	readonly foregroundWindowSeconds: number;
	readonly hardLimitSeconds: number;
}

export const defaultEvalDeadlineSeconds: EvalDeadlineSeconds = {
	runBudgetSeconds: DEFAULT_RUN_BUDGET_SECONDS,
	detachAfterSeconds: Math.min(defaultCodemodeSettings.cellTimeoutSeconds, DEFAULT_FOREGROUND_WINDOW_SECONDS),
	foregroundWindowSeconds: DEFAULT_FOREGROUND_WINDOW_SECONDS,
	hardLimitSeconds: DEFAULT_HARD_LIMIT_SECONDS,
};

function timeoutFieldDescription(deadlines: EvalDeadlineSeconds): string {
	return `Run budget in seconds for this cell's own execution (default ${deadlines.runBudgetSeconds}s); time parked in host tool calls such as agent() or tool.* is not charged. When it runs out the cell is killed, and a js cell that cannot settle (a pending timer or Bun.$ command, a synchronous call) restarts its kernel and loses every global. Raise it only for a declared long run; a value above ${deadlines.hardLimitSeconds}s also raises the wall-clock hard limit. It does not move the detach point.`;
}

function onTimeoutFieldDescription(deadlines: EvalDeadlineSeconds): string {
	return `'detach' (interactive default): the call returns after ${deadlines.detachAfterSeconds}s of the cell's own work (a host tool call in flight can hold it up to the ${deadlines.foregroundWindowSeconds}s foreground window) while the cell keeps running; completion arrives as a notification. 'error' (print/json default): the call blocks until the cell settles or a deadline kills it.`;
}

export interface EvalToolInput {
	readonly language: EvalLanguage;
	readonly code: string;
	readonly action?: "run";
	readonly summary: string;
	readonly timeout?: number;
	readonly on_timeout?: "detach" | "error";
	readonly reset?: boolean;
	/** Run in a fresh sandbox VM instead of the persistent kernel; accepted only while `sandbox.enabled` is on. */
	readonly isolate?: boolean;
	/** Set when the call omitted language and it was filled (senpi#5154); the result then says so. */
	readonly language_inferred?: "only-enabled-language" | "code-markers";
}

export interface EvalListInput {
	readonly action: "list";
}

export type EvalControlInput =
	| EvalListInput
	| {
			readonly action: "peek" | "stop";
			readonly cell_id: string;
	  };

export type EvalToolRequest = EvalToolInput | EvalControlInput;

// Run fields are optional at the root for control calls, but required in the run branch.
const LANGUAGE_FIELD_DESCRIPTION =
	"REQUIRED for run. Kernel that runs the cell; each language keeps its own persistent state across eval calls.";
const CODE_FIELD_DESCRIPTION = "REQUIRED for run. Cell body, verbatim.";

function evalInputProperties<Language extends TSchema>(languageSchema: Language, deadlines: EvalDeadlineSeconds) {
	return {
		action: Type.Optional(
			Type.Union([Type.Literal("run"), Type.Literal("peek"), Type.Literal("stop"), Type.Literal("list")], {
				description:
					"Defaults to run. peek and stop require cell_id. list: live and recently settled cells across languages.",
			}),
		),
		language: Type.Optional(languageSchema),
		code: Type.Optional(Type.String({ description: CODE_FIELD_DESCRIPTION })),
		summary: Type.Optional(
			Type.String({
				description:
					"REQUIRED for run. One line in the language the user writes in: a progress update saying what you are doing and why, not a label for the code; shown in the TUI while the cell runs.",
			}),
		),
		timeout: Type.Optional(Type.Number({ minimum: 1, description: timeoutFieldDescription(deadlines) })),
		on_timeout: Type.Optional(
			Type.Union([Type.Literal("detach"), Type.Literal("error")], {
				description: onTimeoutFieldDescription(deadlines),
			}),
		),
		reset: Type.Optional(
			Type.Boolean({
				description: "Reset this language kernel before running; refused while that language has live cells.",
			}),
		),
		cell_id: Type.Optional(Type.String({ minLength: 1, description: "Eval cell id for peek or stop." })),
	};
}

function evalLanguageUnion(languages: readonly EvalLanguage[]) {
	return Type.Union(
		languages.map((item) => Type.Literal(item)),
		{ description: LANGUAGE_FIELD_DESCRIPTION },
	);
}

const fullEvalInputSchema = Type.Object(
	evalInputProperties(evalLanguageUnion(evalLanguageOrder), defaultEvalDeadlineSeconds),
);

/** Runtime accepts a discriminated run/control union. */
export type EvalInputSchema = TUnsafe<EvalToolRequest> & Pick<typeof fullEvalInputSchema, "properties">;

const ISOLATE_FIELD_DESCRIPTION =
	"js only. Fresh sandbox per call: no persistence, no fs/net/process/timers; only tool.* plus print/display.";

export function createEvalInputSchema(
	enabled: EnabledEvalLanguages,
	deadlines: EvalDeadlineSeconds = defaultEvalDeadlineSeconds,
	options: { readonly sandbox?: boolean } = {},
): EvalInputSchema {
	const languages = enabledLanguageList(enabled);
	if (languages.length === 0) throw new Error("eval requires at least one enabled language");
	const languageSchema = evalLanguageUnion(languages);
	// The sandbox field exists in the schema only while sandbox cells are turned on, so the default schema
	// (and the prompt built from it) stays exactly what it was.
	const properties =
		options.sandbox === true && languages.includes("js")
			? {
					...evalInputProperties(languageSchema, deadlines),
					isolate: Type.Optional(Type.Boolean({ description: ISOLATE_FIELD_DESCRIPTION })),
				}
			: evalInputProperties(languageSchema, deadlines);
	return Type.Unsafe<EvalToolRequest>(
		Type.Object(properties, {
			// Keep branches self-contained for Mistral-hosted GLM (#2240).
			anyOf: [
				Type.Object(
					{ ...properties, action: Type.Optional(Type.Literal("run")) },
					{ required: ["language", "code", "summary"] },
				),
				Type.Object({ action: Type.Literal("list") }),
				Type.Object(
					{ action: Type.Union([Type.Literal("peek"), Type.Literal("stop")]), cell_id: properties.cell_id },
					{ required: ["action", "cell_id"] },
				),
			],
		}),
	) as EvalInputSchema;
}
export type EvalKernelResult = Extract<KernelToHostMessage, { type: "result" }>;
export type EvalToolCallMessage = Extract<KernelToHostMessage, { type: "tool-call" }>;

export type HostCellOutcome =
	| { readonly ok: true; readonly valueRepr?: string }
	| { readonly ok: false; readonly error: { readonly message: string; readonly name?: string } };

/**
 * Work the host runs in the cell's place when the entry reaches the front of the kernel's queue: no code is
 * sent to the interpreter, and aborting the signal (interrupt, timeout, kernel close) ends it without
 * restarting the interpreter.
 */
export type HostCellExecutor = (context: {
	readonly signal: AbortSignal;
	readonly emit: (message: KernelToHostMessage) => void;
}) => Promise<HostCellOutcome>;

export interface EvalKernelRunInput {
	readonly cellId: string;
	readonly code: string;
	readonly host?: HostCellExecutor;
	readonly timeoutMs?: number;
	readonly onStarted?: () => void;
	readonly onMessage?: (message: KernelToHostMessage) => void;
	/** Globals of the tools active when the cell was submitted; kernels without preludes ignore them. */
	readonly kernelPreludes?: readonly KernelPreludeContribution[];
	/**
	 * Python only: read when the cell starts running (not when it was queued), so a cell queued behind `%pip`
	 * sees the revision it published. `""` means no environment: the previous revision leaves the import path.
	 */
	readonly envRoot?: () => string;
	/** The file a `%load` cell runs: tracebacks name it and its relative imports resolve from its directory. */
	readonly sourceFile?: string;
	/** User-facing `%load` path remembered for loss notices when the cell succeeds. */
	readonly loadedPath?: string;
	/**
	 * JavaScript only: the session's managed package revision; bare imports that do not resolve from cwd fall back to
	 * it. Read when the cell starts running (not when it was queued), so a cell queued behind `%bun add` resolves the
	 * revision that install published.
	 */
	readonly packageRoot?: () => string | undefined;
	/**
	 * Called when the cell's turn comes in the kernel's queue, never earlier: what to run instead of `code` (a `%load`
	 * cell's file), or a refusal that settles the cell as failed in queue order.
	 */
	readonly resolveAtStart?: () => CellSourceAtStart;
	/**
	 * Subprocess kernels attach this to the cell's host calls, and the host gives those calls the cell's kernel tools
	 * and streams their partial results into the cell's live update.
	 * A fresh secret per run, sent only to the kernel that runs the cell; never a model-visible id.
	 */
	readonly bridgeCellToken?: string;
}

export type CellSourceAtStart =
	| { readonly ok: true; readonly code: string; readonly sourceFile?: string }
	| { readonly ok: false; readonly message: string };

export interface KernelInterruptHandle {
	/** Resolves once the kernel knows whether user state survived the interrupt. */
	readonly stateRetained: Promise<boolean>;
	/** Extra outcome detail worth showing the model, e.g. that a blocked worker was abandoned. */
	readonly note?: string;
}

/** An unstarted cell a dead kernel hands back, so its replacement runs it with the same input and callbacks. */
export interface PendingCell {
	readonly input: EvalKernelRunInput;
	readonly settle: (result: EvalKernelResult) => void;
}

export interface EvalKernel {
	run(input: EvalKernelRunInput): Promise<EvalKernelResult>;
	cancelQueued(cellId: string, reason: string): boolean;
	interrupt(reason?: string, cellId?: string): Promise<KernelInterruptHandle>;
	queueSnapshot(): { activeCellId: string | null; queuedCellIds: readonly string[] };
	deliverToolReply(message: Extract<HostToKernelMessage, { type: "tool-reply" }>): void;
	reset(): Promise<void>;
	close(): Promise<void>;
	/** Names this kernel has registered; JS collides with other languages in the same session. */
	listKernelToolNames?(): readonly string[];
	/** False once the interpreter died on its own; the session manager then replaces the instance. */
	isAlive?(): boolean;
	/** Hands over, and forgets, every queued cell of a dead kernel that never started. */
	drainPending?(): readonly PendingCell[];
	/**
	 * Ends the kernel only when nothing is alive in it. True: it ended itself and is closed exactly as after `close()`.
	 * False: something a cell left is alive, or a cell is running or queued; the kernel stays, state intact. Only a
	 * kernel whose runtime can tell (JavaScript) has it.
	 */
	retireIfIdle?(): Promise<boolean>;
	/** Describes this kernel's registered kernel tools; only an in-process JS kernel has them. */
	describeKernelTools?(names: readonly string[]): Promise<KernelToolsDescribeResult>;
	/** Invokes one of this kernel's kernel tools; present exactly when `describeKernelTools` is. */
	invokeKernelTool?: ExtensionKernelTools["invoke"];
}

export interface EvalKernelManager {
	getKernel(language: EvalLanguage, onMessage: (message: KernelToHostMessage) => void): Promise<EvalKernel>;
	/**
	 * Drops the per-cell listener `getKernel` registered for `language` once that cell settled.
	 * Identity-checked, so releasing a superseded listener never unbinds a newer cell's listener.
	 */
	releaseKernelListener?(language: EvalLanguage, onMessage: (message: KernelToHostMessage) => void): void;
	/**
	 * Binds a running cell's kernel-tools capability to the host calls that carry `token` (subprocess kernels reach
	 * the host over the bridge, outside the cell's async context). The returned release runs when the cell settles.
	 */
	bindCellKernelTools?(token: string, capability: KernelToolsCapability): () => void;
	/** Streams the partial results of the tools a subprocess-kernel cell calls over the bridge into that cell (#6167). */
	bindCellToolUpdates?(token: string, sink: CellToolUpdateSink): () => void;
}

export type ExecuteTool = (
	toolName: string,
	params: unknown,
	options?: { signal?: AbortSignal; onUpdate?: AgentToolUpdateCallback<unknown>; activateInactiveTool?: boolean },
) => Promise<AgentToolResult<unknown>>;

export interface EvalToolCallSummary {
	readonly name: string;
	readonly ok: boolean;
	readonly error?: string;
	readonly callId?: string;
	readonly args?: unknown;
	readonly argsTruncated?: boolean;
	readonly durationMs?: number;
	readonly resultPreview?: string;
	readonly details?: unknown;
}

export type EvalStatusEvent = { readonly op: string } & Readonly<Record<string, unknown>>;

/** Identity of the runtime executing a kernel: interpreter or JS host. */
export interface EvalRuntimeInfo {
	readonly name: string;
	readonly version: string;
	readonly path?: string;
	/** JS only: the kernel runs in a child process (`process`), or the cell ran in an isolated QuickJS VM (`sandbox`). */
	readonly isolation?: "process" | "sandbox";
}

export type EvalRuntimes = Readonly<Partial<Record<EvalLanguage, EvalRuntimeInfo>>>;

export type EvalDisplayOutput =
	| { readonly type: "json"; readonly data: unknown }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string }
	| { readonly type: "markdown"; readonly text: string }
	| { readonly type: "status"; readonly event: EvalStatusEvent };

export type EvalCellResult = {
	readonly index: number;
	readonly summary?: string;
	readonly code: string;
	readonly language: EvalLanguage;
	readonly output: string;
	readonly runtime?: EvalRuntimeInfo;
	readonly status: "pending" | "queued" | "running" | "detached" | "complete" | "error" | "cancelled";
	readonly queuedBehind?: readonly string[];
	readonly waitingFor?: QueuedWait;
	readonly exitCode?: number;
	readonly durationMs?: number;
	/** Epoch ms when the cell started; lets renderers tick elapsed time between update events. */
	readonly startedAt?: number;
	readonly statusEvents?: readonly EvalStatusEvent[];
	readonly hasMarkdown?: boolean;
};

export interface EvalListedCell {
	readonly cellId: string;
	readonly language: EvalLanguage;
	readonly state: "queued" | "running" | "detached" | "completed" | "failed" | "cancelled";
	readonly startedAtMs: number;
	readonly queuedBehind?: readonly string[];
	readonly waitingFor?: QueuedWait;
	readonly summary?: string;
}

export interface EvalListDetails {
	readonly action: "list";
	readonly cells: readonly EvalListedCell[];
}

export type EvalResultDetails = EvalToolDetails | EvalListDetails;

/** Workspace source files written while the cell ran without a `write` or `edit` call (senpi#7232). */
export interface EvalWrittenFilesDetails {
	/** Workspace-relative paths, at most the list limit. */
	readonly files: readonly string[];
	/** Every source file written; `files` holds the first of them. */
	readonly total: number;
	/** How many of `files` the write hooks ran for. */
	readonly hooked: number;
	readonly hookFailures?: readonly { readonly path: string; readonly error: string }[];
	/** Why the cell's writes were not checked, when they were not. */
	readonly unchecked?: "git_unavailable" | "over_budget" | "scan_failed" | "check_failed";
}

export interface EvalToolDetails {
	readonly language: EvalLanguage;
	readonly languages?: readonly EvalLanguage[];
	readonly runtime?: EvalRuntimeInfo;
	readonly summary?: string;
	readonly durationMs: number;
	/** True wall-clock elapsed time since the cell started; `durationMs` stays kernel-reported. */
	readonly wallDurationMs?: number;
	/** Exact count of initiated nested tool calls, including calls still pending at settlement. */
	readonly toolCallCount?: number;
	readonly toolCalls: readonly EvalToolCallSummary[];
	readonly truncated: boolean;
	readonly isError?: boolean;
	/** Machine-readable reason for a tool-boundary cancellation. */
	readonly code?: string;
	readonly phase?: string;
	readonly cells?: readonly EvalCellResult[];
	readonly statusEvents?: readonly EvalStatusEvent[];
	readonly jsonOutputs?: readonly unknown[];
	readonly notice?: string;
	readonly meta?: TruncationMeta;
	/** Optional observations: absence means the producer supplied no measurement, not zero. */
	readonly host?: { readonly overheadMs: number };
	readonly scan?: { readonly ran: boolean; readonly ms: number; readonly reason: string };
	readonly admission?: { readonly waitedMs: number; readonly reason: string };
	readonly truncation?: { readonly keptBytes: number; readonly totalBytes: number; readonly artifactPath?: string };
	readonly kernel?: { readonly restarted: boolean; readonly lostGlobals: readonly string[] };
	/** Kernel memory after the cell; its notice text is delivered as its own content part. */
	readonly memory?: EvalMemoryDetails;
	/** What a kernel death did to this cell's state, when one did. */
	readonly kernelState?: EvalKernelState;
	readonly writtenFiles?: EvalWrittenFilesDetails;
}

export type EvalKernelState = NonNullable<EvalKernelResult["kernelState"]>;

export type EvalMemoryDetails = Omit<KernelMemoryReport, "notice">;
