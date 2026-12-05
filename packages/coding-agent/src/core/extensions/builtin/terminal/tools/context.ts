import type { TextContent } from "@earendil-works/pi-ai";
import type { TerminalSessionExit } from "@earendil-works/pi-pty";
import type { TerminalManager } from "../manager.ts";
import type { MonitorEvent, MonitorRegistry } from "../monitor-registry.ts";
import { splitModelOnlyNotices } from "../output-format.ts";
import type { SessionLogger } from "../../../../session-log.ts";
import type { TimeoutAction } from "../settings.ts";

/** Shared dependencies handed to every terminal tool factory. */
export interface TerminalToolContext {
	readonly redactSecretsInOutput?: boolean;
	readonly manager: TerminalManager;
	readonly cwd: string;
	/** Explicit shell path from settings (settings-manager `shellPath`), if any. */
	readonly shellPath?: string;
	readonly defaultCols: number;
	readonly defaultRows: number;
	/** Configured foreground deadline behavior; omitted direct contexts default to background. */
	readonly timeoutAction?: TimeoutAction;
	/** Resolved `terminal.maxDurableMonitors`; omitted contexts admit any number of persistent monitors. */
	readonly maxDurableMonitors?: number | "unlimited";
	/** Resolved `terminal.backgroundAutoReapMinutes`: background sessions are stopped at this age; unset means never. */
	readonly backgroundAutoReapMinutes?: number | undefined;
	/** Resolve the environment for spawned sessions (mirrors core bash `getShellEnv`). */
	readonly getEnv: () => NodeJS.ProcessEnv;
	/**
	 * Current extension session context (set on session_start/model_select), used to
	 * expose PI_* session metadata to spawned commands like the core bash tool does.
	 */
	readonly getSessionContext?: () => import("../../../types.ts").ExtensionContext | undefined;
	/**
	 * Registers a session when it transitions to background liveness; `command` is what it runs, when known, and
	 * `autoReapMinutes` the age at which the opt-in auto-reap stops it.
	 */
	readonly onBackgroundStart?: (
		id: string,
		description: string,
		startedAtMs: number,
		command?: string,
		autoReapMinutes?: number,
	) => void;
	/** A person or the model wrote to a session's stdin (`bash_input`): it is interactive from now on. */
	readonly onSessionInput?: (id: string) => void;
	/** Notified when a background session exits, so the notify layer can wake the agent. */
	readonly onBackgroundExit?: (id: string, runtime: TerminalExitView) => void;
	/** The opt-in auto-reap's one stop at `autoReapMinutes` did not end the session, for `reason`; it keeps running. */
	readonly onBackgroundReapFailed?: (id: string, autoReapMinutes: number, reason: string) => void;
	/** Session-scoped monitor state, sharing the terminal manager's bash-id namespace. */
	readonly monitorRegistry?: MonitorRegistry;
	/** Receives filtered monitor line and terminal-summary events. */
	readonly onMonitorEvent?: (event: MonitorEvent) => void;
	/** Resets session-global wake-budget delivery for a fresh or explicitly rearmed monitor. */
	readonly onMonitorRearmed?: (id: string) => void;
	/** Clears notifier bookkeeping when multiple paused monitors are resumed. */
	readonly onMonitorsResumed?: (ids: readonly string[]) => void;
	/**
	 * Lazy persistence: bind the session's lease and manifest recorder before the first durable
	 * registration. Resolves immediately when persistence is already bound or unavailable.
	 */
	readonly ensurePersistence?: () => Promise<void>;
	/**
	 * The tool child's execution barrier for terminal launches (senpi#3566 todo 9). When set, every command starts
	 * behind a go-line shim inside its PTY: `wrap` rewrites the launch, and `release` records the started session with
	 * the server and only then lets the command run. Absent on the in-process path, which spawns exactly as before.
	 */
	readonly launchBarrier?: TerminalLaunchBarrier;
	/** Where a stalled spawn is reported (senpi#6189); defaults to the agent directory's session log. */
	readonly sessionLogger?: Pick<SessionLogger, "warn">;
}

/** What a background exit notice reads: on the tool child it is a summary the child sent, not the live session. */
export interface TerminalExitView {
	readonly exitResult: Pick<TerminalSessionExit, "exitCode" | "signal" | "cancelled" | "timedOut"> | null;
	/** Set when the opt-in auto-reap stopped the session at this age (senpi#6201). */
	readonly autoReapedAfterMinutes?: number;
	/**
	 * Set when `interrupt { background: "stop" }` stopped the session: its notice does not wake. `turnId` is the interrupted
	 * turn that started it; absent when the stop took the session's whole background set (senpi#7862).
	 */
	readonly stoppedByInterrupt?: { readonly turnId?: string };
	fullOutput(): string;
}

export interface TerminalLaunchBarrier {
	wrap(command: string, args: readonly string[]): { readonly command: string; readonly args: readonly string[] };
	release(session: {
		readonly pid: number | undefined;
		write(data: string): unknown;
		onExit(listener: (exitCode: number | null) => void): unknown;
	}): Promise<void>;
}

/** Minimal tool-result shape returned by the terminal tools. */
export interface TerminalToolResult {
	content: TextContent[];
	details: Record<string, unknown> | undefined;
	isError?: boolean;
}

/**
 * Resolve a stable "mon_" monitor id to its current runtime id (bash_N/watch_N), passing a
 * runtime id through unchanged. Companion tools may run against a manager that does not
 * implement `resolveId` (narrower embedder/test managers expose `get` only); such managers
 * have never seen a `mon_` id, so falling back to the id verbatim preserves the lookup they
 * already supported. This is the single choke point for that rule — do not inline it.
 */
export function resolveTerminalId(
	manager: Pick<TerminalManager, "get"> & Partial<Pick<TerminalManager, "resolveId">>,
	id: string,
): string {
	return manager.resolveId?.(id) ?? id;
}

export function textResult(
	text: string,
	extra?: { details?: Record<string, unknown>; isError?: boolean },
): TerminalToolResult {
	return { content: [{ type: "text", text }], details: extra?.details, isError: extra?.isError };
}

export function errorResult(text: string): TerminalToolResult {
	return { content: [{ type: "text", text }], details: undefined, isError: true };
}

/** A result whose truncation/drop notices are model-only parts (see `splitModelOnlyNotices`). */
export function noticedResult(
	text: string,
	notices: ReadonlyArray<string | undefined>,
	extra?: { details?: Record<string, unknown>; isError?: boolean },
): TerminalToolResult {
	return { content: splitModelOnlyNotices(text, notices), details: extra?.details, isError: extra?.isError };
}
