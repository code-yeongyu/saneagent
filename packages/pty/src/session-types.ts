import type { Buffer } from "node:buffer";
import type { NativePtyLoadResult } from "./native-loader.ts";

export type TerminalSessionBackend = "native" | "pipe-fallback" | "bun";
export type TerminalSessionDataHandler = (chunk: Buffer) => void;
export type TerminalSessionSignal = NodeJS.Signals;

export interface TerminalSessionOptions {
	readonly command?: string;
	readonly args?: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly cols?: number;
	readonly rows?: number;
	readonly timeoutMs?: number;
	readonly rawTailBytes?: number;
}

export interface TerminalSessionNativeOptions {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	/** The whole child environment (`undefined` = deleted); `toNativeOptions` builds it with `childEnvironment`. */
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly cols: number;
	readonly rows: number;
	readonly timeoutMs?: number;
}

export interface TerminalSessionTerminateOptions {
	/** Signal delivered first; defaults to SIGTERM. */
	readonly signal?: TerminalSessionSignal;
	/** How long to wait for a graceful exit before escalating to SIGKILL. Default 5000ms. */
	readonly graceMs?: number;
	/** How long to wait for the exit after SIGKILL before giving up. Default 1000ms. */
	readonly forcedGraceMs?: number;
}

export interface TerminalSessionOperationResult {
	readonly ok: boolean;
	readonly note: string;
	readonly code?: string;
	readonly idempotent?: boolean;
}

export interface TerminalSessionExitError {
	readonly code: string;
	readonly message: string;
}

export interface TerminalSessionExit {
	readonly backend: TerminalSessionBackend;
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly cancelled: boolean;
	readonly timedOut: boolean;
	readonly error?: TerminalSessionExitError;
}

export type TerminalSessionExitState =
	| {
			readonly status: "not_started" | "running";
			readonly exit: null;
	  }
	| {
			readonly status: "exited";
			readonly exit: TerminalSessionExit;
	  };

export interface TerminalSessionHandle {
	readonly onData?: (handler: TerminalSessionDataHandler) => () => void;
	readonly write: (data: string | Uint8Array) => TerminalSessionOperationResult | undefined;
	readonly resize: (cols: number, rows: number) => TerminalSessionOperationResult | undefined;
	readonly kill: (signal?: TerminalSessionSignal) => TerminalSessionOperationResult | undefined;
	readonly waitExit?: () => Promise<unknown>;
	readonly wait?: () => Promise<unknown>;
	readonly pid?: number;
	readonly processGroupId?: number;
	/** After the settle, whether processes the command started are still in its process group (pipe fallback only). */
	readonly leftoverAlive?: () => boolean;
	readonly waitLeftoverGone?: (graceMs: number) => Promise<boolean>;
}

export type CreateNativeTerminalSession = (
	options: TerminalSessionNativeOptions,
	onData: TerminalSessionDataHandler,
) => TerminalSessionHandle;

/** A tree kill that could not read the process table in time and signalled the process group only (senpi#7863). */
export interface TerminalSessionTreeKillFallback {
	readonly pid: number;
	readonly signal: TerminalSessionSignal;
}

export interface TerminalSessionDependencies {
	/** Told when a tree kill fell back to the process group alone, so the embedder can log it. */
	readonly onTreeKillFallback?: (fallback: TerminalSessionTreeKillFallback) => void;
	readonly nativeLoadResult?: NativePtyLoadResult;
	readonly createNativeSession?: CreateNativeTerminalSession;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly runtimeVersions?: import("./session-bun.ts").BunRuntimeVersions;
	readonly bunRuntime?: import("./session-bun.ts").BunRuntime;
}
