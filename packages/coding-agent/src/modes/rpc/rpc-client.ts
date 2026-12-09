/**
 * RPC Client for programmatic access to the coding agent.
 *
 * Spawns the agent in RPC mode and provides a typed API for all operations.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { Socket } from "node:net";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { PromptDisposition, QueuedInputDisposition, SessionStats } from "../../core/agent-session.ts";
import type { SessionRetryFallbackProfile } from "../../core/agent-session-runtime.ts";
import type { BashResult } from "../../core/bash-executor.ts";
import { type ClientMessageIdentity, clientMessageIdentity } from "../../core/client-message-identity.ts";
import type { CompactionResult } from "../../core/compaction/index.ts";
import type { ServiceTier } from "../../core/extensions/builtin/service-tier.ts";
import type { ResolvedMessagePath } from "../../core/message-path-resolution.ts";
import { MissingSessionCwdError } from "../../core/session-cwd.ts";
import type { TelemetryConsent } from "../../core/telemetry-consent.ts";
import { unknownCommandErrorFromWire } from "../../core/unknown-command.ts";
import { signalSpawnedChild } from "../../utils/child-signal.ts";
import { DETACH_CONNECTION_CAPABILITY } from "./custom-capability.ts";
import { ORIGIN_HOST_INSTANCE_FIELD, originHostInstance } from "./host-observe-request.ts";
import { RpcCommandError } from "./rpc-command-error.ts";
import { handleRpcReply, UnawaitedReplies } from "./rpc-client-replies.ts";
import {
	RpcClientAdmissions,
	type CompactOpenResult,
	type LegacyOpenResult,
	type RpcOpenOptions,
} from "./rpc-client-admissions.ts";
export { RpcCommandError } from "./rpc-command-error.ts";
export type { RpcClientEvent, RpcEventListener, RpcProviderAccountEvent } from "./rpc-client-events.ts";

import type { SessionEntry, SessionTreeNode } from "../../core/session-manager.ts";
import type { ThreadSettledBy } from "../../core/session-settled.ts";
import type { ThinkingLevelSource } from "../../core/session-thinking-memory.ts";
import type { JsonAgentSessionEvent } from "../json-event.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import { isProviderAccountEvent, type RpcClientEvent, type RpcEventListener } from "./rpc-client-events.ts";
import { childEnvironmentOf } from "./host-identity-env.ts";
import { connectRpcClientSocket } from "./rpc-client-socket.ts";
import {
	armRequestDeadline,
	OPEN_AFTER_QUEUED_DEADLINE_MS,
	openStalledMessage,
	PROMPT_ACK_MAX_WAIT_MS,
	PROMPT_AFTER_QUEUED_DEADLINE_MS,
	PROMPT_COMPACTION_DEADLINE_MS,
	promptStalledMessage,
	REQUEST_DEADLINE_MS,
	RpcRequestTimeoutError,
	requestDeadlineMs,
} from "./rpc-request-deadline.ts";
import type {
	EditAssistantMessageResult,
	EditUserMessageResult,
	RpcCommand,
	RpcBackgroundSet,
	RpcDetachDeferredReason,
	RpcEvalCell,
	RpcEvalCellSnapshot,
	RpcExtensionUIProgress,
	RpcExtensionUIResponse,
	RpcProviderAccount,
	RpcResponse,
	RpcSessionModelEntry,
	RpcSessionState,
	RpcSlashCommand,
	RpcUnloadAnswer,
} from "./rpc-types.ts";
import { RPC_ERROR_SESSION_NOT_ATTACHED, RPC_ERROR_UNKNOWN_COMMAND } from "./rpc-types.ts";

// ============================================================================
// Types
// ============================================================================

/** Distributive Omit that works with union types */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

/** RpcCommand without the id field (for internal send) */
type RpcCommandBody = DistributiveOmit<RpcCommand, "id">;

export interface RpcClientOptions {
	/** Connect to an existing multi-session Unix socket instead of spawning a child. */
	socketPath?: string;
	/** Endpoint credential lookup only; does not change the client's configuration profile. */
	keyRoot?: string;
	/** Called once when an established transport disconnects. */
	onDisconnect?: (error: RpcTransportGoneError) => void;
	/** Path to the CLI entry point (default: searches for dist/cli.js) */
	cliPath?: string;
	/** Working directory for the agent */
	cwd?: string;
	/** Environment variables */
	env?: Record<string, string>;
	/** Provider to use */
	provider?: string;
	/** Model ID to use */
	model?: string;
	/** Additional CLI arguments */
	args?: string[];
}

export interface ModelInfo {
	provider: string;
	id: string;
	contextWindow: number;
	reasoning: boolean;
	supportedThinkingLevels?: ThinkingLevel[];
}

type PromptOptions = ClientMessageIdentity & {
	images?: ImageContent[];
	streamingBehavior?: "steer" | "followUp";
	thinkingLevel?: ThinkingLevel;
	promptDisposition?: (disposition: PromptDisposition) => void;
	preflightResult?: (success: boolean) => void;
	sessionTitlePrompt?: string | false;
	expandPromptTemplates?: boolean;
	unknownCommandAsText?: boolean;
};

// ============================================================================
// RPC Client
// ============================================================================

export class RpcTransportGoneError extends Error {
	readonly code = "rpc_transport_gone" as const;

	constructor(message = "Shared RPC host is unavailable") {
		super(message);
		this.name = "RpcTransportGoneError";
	}
}

export function isTransportGoneError(error: unknown): error is RpcTransportGoneError {
	return (
		error instanceof RpcTransportGoneError ||
		(error instanceof Error &&
			(error.message === "Client not started" ||
				error.message.startsWith("RPC transport is not writable.") ||
				error.message === "RPC socket closed"))
	);
}

/** The options of a typed `abort` (see `docs/rpc.md`, `abort`). */
export type RpcAbortOptions = Omit<Extract<RpcCommand, { type: "abort" }>, "type" | "id" | "sessionId">;
/** The host's answer to a typed `abort`; an older host answers with no data. */
export type RpcAbortAnswer = Extract<RpcResponse, { command: "abort"; success: true }>["data"];
/** `get_effect_status`: the receipt, or proof the whole transcript holds none. */
export type RpcEffectStatusAnswer = Extract<RpcResponse, { command: "get_effect_status"; success: true }>["data"];
/** `get_pending_inputs`: pending inputs in durable custody, and an outcome for each known id. */
export type RpcPendingInputsAnswer = Extract<RpcResponse, { command: "get_pending_inputs"; success: true }>["data"];
/** `get_auth_providers`: one row per provider (auth status, `loginId`), never a credential. */
export type RpcAuthProvidersAnswer = Extract<RpcResponse, { command: "get_auth_providers"; success: true }>["data"];
/** `logout`: user-facing notices and a remote revocation status; absent when there is nothing to say. */
export type RpcLogoutAnswer = Extract<RpcResponse, { command: "logout"; success: true }>["data"];

export class RpcClientOpenInFlightError extends Error {
	readonly code = "open_session_in_flight" as const;

	constructor() {
		super("An open_session request is already in flight");
		this.name = "RpcClientOpenInFlightError";
	}
}

// Keep pre-lease startup delivery bounded by both record count and wire size.
const MAX_PENDING_SESSION_EVENTS = 512;
const MAX_PENDING_SESSION_EVENT_BYTES = 1024 * 1024;

export class RpcClient {
	readonly admissions = new RpcClientAdmissions((command) => this.send(command, false));
	private process: ChildProcess | null = null;
	private socket: Socket | null = null;
	private stopReadingStdout: (() => void) | null = null;
	private eventListeners: RpcEventListener[] = [];
	/** Replies to records this client sent without waiting (senpi#5761), consumed quietly. */
	private readonly unawaitedReplies = new UnawaitedReplies();
	private pendingRequests: Map<
		string,
		{
			readonly sessionId: string | undefined;
			resolve: (response: RpcResponse) => void;
			reject: (error: Error) => void;
			onResponse?: (response: RpcResponse) => void;
			onReject?: (error: Error) => void;
			onQueued?: (position: unknown) => void;
			onCompaction?: (compacting: boolean) => void;
		}
	> = new Map();
	private requestId = 0;
	private sessionId: string | undefined;
	/**
	 * Compactions observed for this client's session and not yet ended, keyed by operation id (`""` for
	 * hosts that send none), with the time each started. Tracking each operation separately means a
	 * stale or overlapping start never hides another operation's end.
	 */
	private readonly compactions = new Map<string, number>();
	private pendingOpenSession = false;
	private pendingSessionEvents: Array<{ sessionId: string; event: RpcClientEvent; bytes: number }> = [];
	private pendingSessionEventBytes = 0;
	private stderr = "";
	private exitError: Error | null = null;
	private requestExpired = false;
	private disconnectNotified = false;
	private stopping = false;
	private options: RpcClientOptions;
	/** The host generation this client runs inside, named on every socket request (#3272). */
	private readonly originHost = originHostInstance();

	constructor(options: RpcClientOptions = {}) {
		this.options = options;
		// The event stream is already scoped to this client's session, including
		// pre-lease events replayed after open_session.
		this.onEvent((event) => {
			switch (event.type) {
				case "compaction_start": {
					const key = event.requestId ?? "";
					if (this.compactions.has(key)) return;
					this.compactions.set(key, Date.now());
					break;
				}
				case "compaction_end":
					if (!this.compactions.delete(event.requestId ?? "")) return;
					break;
				case "session_replaced":
					this.compactions.clear();
					break;
				default:
					return;
			}
			for (const pending of this.pendingRequests.values()) {
				if (pending.sessionId === this.sessionId) pending.onCompaction?.(this.isCompacting());
			}
		});
	}

	/**
	 * Start the RPC agent process.
	 */
	async start(): Promise<void> {
		if (this.process || this.socket) {
			throw new Error("Client already started");
		}

		this.exitError = null;
		this.compactions.clear();
		this.stopping = false;
		this.disconnectNotified = false;
		this.requestExpired = false;
		if (this.options.socketPath) {
			await this.startSocket(this.options.socketPath);
			return;
		}

		const cliPath = this.options.cliPath ?? "dist/cli.js";
		const args = ["--mode", "rpc"];

		// A lone --provider is a CLI error; without a model the host keeps its default model, as before.
		if (this.options.provider && this.options.model) {
			args.push("--provider", this.options.provider);
		}
		if (this.options.model) {
			args.push("--model", this.options.model);
		}
		if (this.options.args) {
			args.push(...this.options.args);
		}

		const childProcess = spawn("node", [cliPath, ...args], {
			cwd: this.options.cwd,
			env: {
				// A stdio child never reads the host's supervisor hand-off (senpi#5635).
				...childEnvironmentOf(process.env),
				// The spawned child must BE the process this client signals and reaps. An ambient
				// SENPI_RUNTIME=bun pin makes the launcher re-exec under Bun via spawnSync, so a
				// SIGTERM to the wrapper leaves the Bun host running: it keeps the session lease
				// and keeps writing session state after stop() resolved. Pin the runtime to the
				// interpreter chosen here; options.env is
				// spread last so a caller can still override the pin explicitly.
				SENPI_RUNTIME: "node",
				...this.options.env,
			},
			stdio: ["pipe", "pipe", "pipe"],
			// Callers may be console-less on win32 (GUI hosts, detached daemons), and a
			// console-subsystem child would then allocate a fresh visible terminal window.
			windowsHide: true,
		});
		this.process = childProcess;

		// Collect stderr for debugging
		childProcess.stderr?.on("data", (data) => {
			this.stderr += data.toString();
			process.stderr.write(data);
		});

		childProcess.once("exit", (code, signal) => {
			if (this.process !== childProcess) return;
			const error = this.createProcessExitError(code, signal);
			this.exitError = error;
			this.rejectPendingRequests(error);
		});
		childProcess.once("error", (error) => {
			if (this.process !== childProcess) return;
			const processError = new Error(`Agent process error: ${error.message}. Stderr: ${this.stderr}`);
			this.exitError = processError;
			this.rejectPendingRequests(processError);
		});
		childProcess.stdin?.on("error", (error) => {
			if (this.process !== childProcess) return;
			const stdinError =
				this.exitError ?? new Error(`Agent process stdin error: ${error.message}. Stderr: ${this.stderr}`);
			this.exitError = stdinError;
			this.rejectPendingRequests(stdinError);
		});

		// Set up strict JSONL reader for stdout.
		this.stopReadingStdout = attachJsonlLineReader(childProcess.stdout!, (line) => {
			this.handleLine(line);
		});

		// Wait a moment for process to initialize
		await new Promise((resolve) => setTimeout(resolve, 100));

		if (this.process.exitCode !== null) {
			const error = this.exitError ?? this.createProcessExitError(this.process.exitCode, this.process.signalCode);
			this.exitError = error;
			throw error;
		}
	}

	/**
	 * Whether a compaction is in progress for this client's session. A start whose end never arrives (a
	 * dropped frame, or a host that stopped without one) stops counting once it is older than the
	 * compaction budget, so it cannot leave every later prompt on the long wait.
	 */
	private isCompacting(): boolean {
		const now = Date.now();
		for (const [key, startedAt] of this.compactions) {
			if (now - startedAt >= PROMPT_COMPACTION_DEADLINE_MS) this.compactions.delete(key);
		}
		return this.compactions.size > 0;
	}

	/**
	 * Stop the RPC agent process.
	 */
	async stop(): Promise<void> {
		this.compactions.clear();
		this.pendingOpenSession = false;
		this.pendingSessionEvents = [];
		this.pendingSessionEventBytes = 0;
		if (this.socket) {
			this.stopping = true;
			this.stopReadingStdout?.();
			this.stopReadingStdout = null;
			this.socket.destroy();
			this.socket = null;
			this.sessionId = undefined;
			this.pendingOpenSession = false;
			this.pendingSessionEvents = [];
			this.notifyDisconnect(new RpcTransportGoneError());
			return;
		}
		if (!this.process) return;

		this.stopReadingStdout?.();
		this.stopReadingStdout = null;
		signalSpawnedChild(this.process, "SIGTERM");

		// Wait for process to exit
		await new Promise<void>((resolve) => {
			const timeout = setTimeout(() => {
				if (this.process) signalSpawnedChild(this.process, "SIGKILL");
				resolve();
			}, 1000);

			this.process?.on("exit", () => {
				clearTimeout(timeout);
				resolve();
			});
		});

		this.process = null;
		this.pendingRequests.clear();
	}

	private async startSocket(path: string): Promise<void> {
		const socket = await connectRpcClientSocket(path, this.options);
		this.socket = socket;
		this.stopReadingStdout = attachJsonlLineReader(socket, (line) => this.handleLine(line));
		socket.once("close", () => {
			if (this.socket !== socket) return;
			this.socket = null;
			this.notifyDisconnect(new RpcTransportGoneError());
		});
		socket.once("error", (error) => {
			if (this.socket !== socket) return;
			this.notifyDisconnect(new RpcTransportGoneError());
			void error;
		});
	}

	/**
	 * Subscribe to agent events.
	 */
	onEvent(listener: RpcEventListener): () => void {
		this.eventListeners.push(listener);
		return () => {
			const index = this.eventListeners.indexOf(listener);
			if (index !== -1) {
				this.eventListeners.splice(index, 1);
			}
		};
	}

	/**
	 * Get collected stderr output (useful for debugging).
	 */
	getStderr(): string {
		return this.stderr;
	}

	// =========================================================================
	// Command Methods
	// =========================================================================

	/** `clientId` names this client on every connection it opens (capability `client_identity`); send it each time. */
	async setClientInfo(width: number, capabilities?: string[], clientId?: string): Promise<void> {
		await this.send(
			{ type: "set_client_info", width, capabilities, ...(clientId !== undefined && { client_id: clientId }) },
			this.sessionId !== undefined,
		);
	}

	async openSession(options: RpcOpenOptions & { admissionId: string }): Promise<CompactOpenResult>;
	async openSession(options: RpcOpenOptions & { admissionId?: undefined }): Promise<LegacyOpenResult>;
	async openSession(options: RpcOpenOptions): Promise<LegacyOpenResult | CompactOpenResult>;
	async openSession(options: RpcOpenOptions): Promise<LegacyOpenResult | CompactOpenResult> {
		if (this.pendingOpenSession) throw new RpcClientOpenInFlightError();
		this.pendingOpenSession = true;
		try {
			const opened =
				options.admissionId === undefined
					? this.getData<LegacyOpenResult>(await this.send({ type: "open_session", ...options }, false))
					: await this.admissions.open({ ...options, admissionId: options.admissionId });
			this.sessionId = opened.sessionId;
			this.compactions.clear();
			this.pendingOpenSession = false;
			this.flushPendingSessionEvents();
			return opened;
		} catch (error) {
			this.pendingOpenSession = false;
			this.pendingSessionEvents = [];
			this.pendingSessionEventBytes = 0;
			throw error;
		}
	}

	async sendExtensionUIResponse(response: RpcExtensionUIResponse): Promise<void> {
		await this.send(response, true, undefined, false);
	}

	async resumeSession(): Promise<void> {
		await this.send({ type: "resume_session" });
	}

	/**
	 * Task-parent run controls (senpi#3811), sent on a `task_parent` connection. A refusal the engine answers as an
	 * error (`wrong_parent`, `task_parent_required`) throws with its message; a stale release is an answer.
	 */
	async pauseForRun(
		command: Omit<Extract<RpcCommand, { type: "pause_for_run" }>, "type" | "id">,
	): Promise<{ held: true; childSeq: number }> {
		return this.getData<{ held: true; childSeq: number }>(await this.send({ ...command, type: "pause_for_run" }));
	}

	async resumeForRun(command: Omit<Extract<RpcCommand, { type: "resume_for_run" }>, "type" | "id">): Promise<{
		released: boolean;
		reason?: "stale" | "not_held";
		otherHoldLive?: boolean;
		turnId?: string;
	}> {
		return this.getData(await this.send({ ...command, type: "resume_for_run" }));
	}

	/** Human input held for a paused session; from a task parent it names the parent session that paused the child. */
	async holdInput(
		command: Omit<Extract<RpcCommand, { type: "hold_input" }>, "type" | "id">,
	): Promise<{ entryId?: string; duplicate?: boolean; alreadyDelivered?: boolean }> {
		return this.getData(await this.send({ ...command, type: "hold_input" }));
	}

	/** Draft update for an open `question` request; fire-and-forget like the response. */
	async sendExtensionUIProgress(progress: RpcExtensionUIProgress): Promise<void> {
		await this.send(progress, true, undefined, false);
	}

	/** `unload_session`: a refusal is an answer (`outcome: "refused"` with reason and action), not a throw. */
	async unloadSession(
		options: Omit<Extract<RpcCommand, { type: "unload_session" }>, "type" | "id" | "sessionId"> & {
			readonly sessionId?: string;
		},
	): Promise<RpcUnloadAnswer> {
		const sessionId = options.sessionId ?? this.sessionId;
		if (!sessionId) throw new Error("unload_session needs a session");
		return this.getData<RpcUnloadAnswer>(await this.send({ ...options, type: "unload_session", sessionId }, false));
	}

	/**
	 * Patch the context the attached session publishes (`set_session_context`); `null` deletes a key.
	 * Rejects with {@link RpcCommandError} carrying the host's code (`session_not_attached`, `invalid_session_context`);
	 * a client with no attached session and no `sessionId` refuses locally with the same `session_not_attached` code.
	 */
	async setSessionContext(
		patch: Record<string, string | number | boolean | null>,
		sessionId = this.sessionId,
	): Promise<void> {
		if (!sessionId) {
			throw new RpcCommandError(
				`${RPC_ERROR_SESSION_NOT_ATTACHED}: set_session_context needs a session`,
				RPC_ERROR_SESSION_NOT_ATTACHED,
				{
					reason: "this client has no attached session",
					action: "attach with openSession first, or pass a sessionId",
				},
			);
		}
		this.getData(await this.send({ type: "set_session_context", sessionId, patch }, false));
	}

	/**
	 * Change this connection's live telemetry answer for an attached session (`set_telemetry_consent`, senpi#7446):
	 * the host collects and delivers the session's telemetry only while it permits it AND every caller granted.
	 * Requires the host capability `telemetry_consent`; rejects with {@link RpcCommandError} (`session_not_attached`).
	 */
	async setTelemetryConsent(consent: TelemetryConsent, sessionId = this.sessionId): Promise<void> {
		if (!sessionId) {
			throw new RpcCommandError(
				`${RPC_ERROR_SESSION_NOT_ATTACHED}: set_telemetry_consent needs a session`,
				RPC_ERROR_SESSION_NOT_ATTACHED,
				{
					reason: "this client has no attached session",
					action: "attach with openSession first, or pass a sessionId",
				},
			);
		}
		this.getData(await this.send({ type: "set_telemetry_consent", sessionId, consent }, false));
	}

	async closeSession(sessionId = this.sessionId): Promise<void> {
		if (!sessionId) return;
		try {
			this.getData(await this.send({ type: "close_session", sessionId }, false));
		} catch (error) {
			if (!isTransportGoneError(error)) throw error;
		}
		if (this.sessionId === sessionId) {
			this.sessionId = undefined;
			this.compactions.clear();
		}
	}

	/**
	 * True once any request on this client passed its deadline: the host stopped answering on this connection, even
	 * when the caller caught that timeout and returned a value of its own (senpi#3283).
	 */
	get hasExpiredRequest(): boolean {
		return this.requestExpired;
	}

	/**
	 * Drop this connection's session attachments and wait until the host confirms they are gone (senpi#3238).
	 * A host without `detach_connection` is left to today's release on socket close: `"unsupported"`.
	 * Otherwise `deferred` names the sessions that still count this connection and `deferredReasons` why each one does
	 * (see `detach_connection`); an older host names no reasons.
	 */
	async detachConnection(): Promise<
		| {
				readonly deferred: readonly string[];
				readonly deferredReasons: Readonly<Record<string, RpcDetachDeferredReason>>;
		  }
		| "unsupported"
	> {
		const info = this.getData<{ capabilities?: unknown }>(await this.send({ type: "get_protocol_info" }, false));
		if (!Array.isArray(info.capabilities) || !info.capabilities.includes(DETACH_CONNECTION_CAPABILITY))
			return "unsupported";
		const data = this.getData<{ deferred?: unknown; deferredReasons?: unknown }>(
			await this.send({ type: "detach_connection" }, false),
		);
		const deferred = Array.isArray(data?.deferred)
			? data.deferred.filter((id): id is string => typeof id === "string")
			: [];
		const reasons =
			typeof data?.deferredReasons === "object" &&
			data.deferredReasons !== null &&
			!Array.isArray(data.deferredReasons)
				? data.deferredReasons
				: {};
		const deferredReasons = Object.fromEntries(
			Object.entries(reasons).filter(
				(entry): entry is [string, RpcDetachDeferredReason] =>
					entry[1] === "turn_running" || entry[1] === "host_draining",
			),
		);
		return { deferred, deferredReasons };
	}

	async listSessions(options?: { observe?: boolean; include_workers?: boolean }): Promise<
		Array<{
			sessionId: string;
			durableSessionId?: string;
			sessionPath?: string;
			cwd: string;
			name?: string;
			status: "opening" | "open" | "closing" | "closed";
			/** Live client attachments; absent from hosts older than the `retain_on_disconnect` capability. */
			attachments?: number;
		}>
	> {
		const response = await this.send({ type: "list_sessions", ...options }, false);
		return this.getData<{
			sessions: Array<{
				sessionId: string;
				durableSessionId?: string;
				sessionPath?: string;
				cwd: string;
				name?: string;
				status: "opening" | "open" | "closing" | "closed";
				attachments?: number;
			}>;
		}>(response).sessions;
	}

	/**
	 * Send a prompt to the agent.
	 * Returns the prompt's disposition after acceptance; use onEvent() to receive streaming events.
	 * If the disposition is "handled", no run started for this prompt, so don't wait for agent_settled.
	 *
	 * The disposition/preflight callbacks mirror AgentSession's local prompt contract:
	 * they fire synchronously while the response frame is dispatched — before any
	 * queued message_start event — so optimistic-echo eligibility is settled in wire
	 * order. A success response without a disposition (older host) maps to "handled"
	 * so the echo degrades to canonical-only rendering instead of double-rendering.
	 */
	async prompt(message: string, images?: ImageContent[]): Promise<PromptDisposition>;
	async prompt(message: string, options?: PromptOptions): Promise<PromptDisposition>;
	async prompt(message: string, optionsOrImages?: PromptOptions | ImageContent[]): Promise<PromptDisposition> {
		const options: PromptOptions = Array.isArray(optionsOrImages)
			? { images: optionsOrImages }
			: (optionsOrImages ?? {});
		const response = await this.send(
			{
				type: "prompt",
				message,
				...clientMessageIdentity(options),
				...(options.images ? { images: options.images } : {}),
				...(options.streamingBehavior ? { streamingBehavior: options.streamingBehavior } : {}),
				...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
				...(options.sessionTitlePrompt !== undefined ? { sessionTitlePrompt: options.sessionTitlePrompt } : {}),
				...(options.expandPromptTemplates !== undefined
					? { expandPromptTemplates: options.expandPromptTemplates }
					: {}),
				...(options.unknownCommandAsText ? { unknownCommandAsText: true } : {}),
			},
			true,
			{
				onResponse: (wireResponse) => {
					if (!wireResponse.success) {
						options?.preflightResult?.(false);
						return;
					}
					const data = (wireResponse as { data?: { disposition?: PromptDisposition } }).data;
					options?.promptDisposition?.(data?.disposition ?? "handled");
					options?.preflightResult?.(true);
				},
				onReject: () => {
					options?.preflightResult?.(false);
				},
			},
		);
		if (!response.success) {
			const failure = response as Extract<RpcResponse, { success: false }>;
			const unknownCommand =
				failure.errorCode === RPC_ERROR_UNKNOWN_COMMAND
					? unknownCommandErrorFromWire(failure.errorData)
					: undefined;
			throw unknownCommand ?? new RpcCommandError(failure.error, failure.errorCode, failure.errorData);
		}
		// Older hosts omit the disposition; "handled" matches the promptDisposition callback fallback.
		return (response as { data?: { disposition?: PromptDisposition } }).data?.disposition ?? "handled";
	}

	async appendUserMessage(content: unknown): Promise<void> {
		await this.send({ type: "append_user_message", content });
	}

	async appendSessionEntry(entry: import("../../core/session-manager.ts").SessionEntry): Promise<void> {
		await this.send({ type: "append_session_entry", entry });
	}

	async sendCustomMessage<T = unknown>(
		message: { customType: string; content: unknown; display: boolean; details?: T },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		await this.send({ type: "send_custom_message", ...message, ...options });
	}

	/**
	 * Start a turn from the current leaf with no new prompt (#1930), for example after an
	 * edited assistant response. Refused with `streaming` or `nothing_to_continue`.
	 */
	async continueFromLeaf(): Promise<void> {
		const response = await this.send({ type: "continue_from_leaf" });
		this.getData(response);
	}

	/**
	 * Queue a steering message to interrupt the agent mid-run.
	 */
	async steer(
		message: string,
		images?: ImageContent[],
		recovery?: ClientMessageIdentity & { enqueueOrder?: number },
	): Promise<QueuedInputDisposition> {
		const response = await this.send({
			type: "steer",
			message,
			images,
			enqueueOrder: recovery?.enqueueOrder,
			...clientMessageIdentity(recovery),
		});
		// Older hosts omit the disposition; degrade like prompt() so clients render only canonical events.
		return this.getData<{ disposition?: QueuedInputDisposition } | undefined>(response)?.disposition ?? "handled";
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 */
	async followUp(
		message: string,
		images?: ImageContent[],
		recovery?: ClientMessageIdentity & { enqueueOrder?: number },
	): Promise<QueuedInputDisposition> {
		const response = await this.send({
			type: "follow_up",
			message,
			images,
			enqueueOrder: recovery?.enqueueOrder,
			...clientMessageIdentity(recovery),
		});
		// Older hosts omit the disposition; degrade like prompt() so clients render only canonical events.
		return this.getData<{ disposition?: QueuedInputDisposition } | undefined>(response)?.disposition ?? "handled";
	}

	/**
	 * Abort current operation. With no options this is the fire-and-forget abort it always was (transport
	 * loss resolves). With options it is the typed abort: `effectId` records a receipt, `awaitIdle` answers
	 * once the turn stopped (or `graceMs` passed), `clearQueue` drains queued input first; the host's
	 * answer (`effectId`, `state`, `effect`, `stopped`, `idle`, `cleared`) is returned.
	 */
	async abort(): Promise<void>;
	async abort(options: RpcAbortOptions): Promise<RpcAbortAnswer>;
	async abort(options?: RpcAbortOptions): Promise<RpcAbortAnswer | undefined>;
	async abort(options?: RpcAbortOptions): Promise<unknown> {
		if (options === undefined) {
			try {
				await this.send({ type: "abort" });
			} catch (error) {
				if (!isTransportGoneError(error)) throw error;
			}
			return;
		}
		return this.getData<RpcAbortAnswer>(await this.send({ ...options, type: "abort" }));
	}

	/**
	 * The newest receipt of one effect (`get_effect_status`, capability `effect_ledger`). With `sessionPath`
	 * the host reads that transcript from disk, so a session no host holds is answered without loading it.
	 */
	async getEffectStatus(
		effectId: string,
		options: { readonly sessionPath?: string } = {},
	): Promise<RpcEffectStatusAnswer> {
		const command = {
			type: "get_effect_status" as const,
			effectId,
			...(options.sessionPath === undefined ? {} : { sessionPath: options.sessionPath }),
		};
		return this.getData<RpcEffectStatusAnswer>(await this.send(command, options.sessionPath === undefined));
	}

	/**
	 * The pending inputs in durable custody (queued, sending, failed) and an explicit outcome for each id in
	 * `knownClientMessageIds` (at most 64), consistent through `throughCursor`.
	 */
	async getPendingInputs(knownClientMessageIds?: readonly string[]): Promise<RpcPendingInputsAnswer> {
		const command = {
			type: "get_pending_inputs" as const,
			...(knownClientMessageIds === undefined ? {} : { knownClientMessageIds: [...knownClientMessageIds] }),
		};
		return this.getData<RpcPendingInputsAnswer>(await this.send(command));
	}

	/** Abort with host refusals and transport loss surfaced to machine callers. */
	async abortStrict(): Promise<void> {
		this.getData(await this.send({ type: "abort" }));
	}

	async abortCompaction(): Promise<void> {
		await this.send({ type: "abort_compaction" });
	}

	async reload(): Promise<{ cancelled: boolean; reason?: string }> {
		const response = await this.send({ type: "reload" });
		return this.getData(response);
	}

	async checkReloadVeto(): Promise<{ cancelled: boolean; reason?: string }> {
		const response = await this.send({ type: "check_reload_veto" });
		return this.getData(response);
	}

	/**
	 * Clear queued steering and follow-up messages, returning their text.
	 */
	async clearQueue(options?: { abortWillFollow?: boolean }): Promise<{
		steering: string[];
		followUp: string[];
		ordered: Array<{ text: string; mode: "steer" | "followUp"; enqueueOrder: number; revision: number }>;
	}> {
		const response = await this.send({ type: "clear_queue", abortWillFollow: options?.abortWillFollow });
		return this.getData(response);
	}

	async getSteeringMessages(): Promise<string[]> {
		const response = await this.send({ type: "get_steering_messages" });
		return this.getData<{ messages: string[] }>(response).messages;
	}

	async getFollowUpMessages(): Promise<string[]> {
		const response = await this.send({ type: "get_follow_up_messages" });
		return this.getData<{ messages: string[] }>(response).messages;
	}

	async abortBranchSummary(): Promise<void> {
		await this.send({ type: "abort_branch_summary" });
	}

	async recordBashResult(command: string, result: BashResult, excludeFromContext?: boolean): Promise<void> {
		await this.send({ type: "record_bash_result", command, result, excludeFromContext });
	}

	async setLabel(entryId: string, label?: string): Promise<void> {
		await this.send({ type: "set_label", entryId, label });
	}

	/**
	 * Start a new session, optionally with parent tracking.
	 * @param parentSession - Optional parent session path for lineage tracking
	 * @returns Object with `cancelled: true` if an extension cancelled the new session
	 */
	async newSession(parentSession?: string): Promise<{ cancelled: boolean }> {
		const response = await this.send({ type: "new_session", parentSession });
		return this.getData(response);
	}

	/**
	 * Get current session state.
	 */
	async getState(): Promise<RpcSessionState> {
		const response = await this.send({ type: "get_state" });
		return this.getData(response);
	}

	/**
	 * Set model by provider and ID.
	 */
	async setModel(
		provider: string,
		modelId: string,
	): Promise<{ provider: string; id: string; systemPromptName?: string }> {
		const response = await this.send({ type: "set_model", provider, modelId });
		return this.getData(response);
	}

	/**
	 * Cycle to next model.
	 */
	async setFavoriteModels(models: RpcSessionModelEntry[]): Promise<void> {
		await this.send({ type: "set_favorite_models", models });
	}

	async setScopedModels(models: RpcSessionModelEntry[]): Promise<void> {
		await this.send({ type: "set_scoped_models", models });
	}

	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<{
		model: { provider: string; id: string };
		thinkingLevel: ThinkingLevel;
		isScoped: boolean;
	} | null> {
		const response = await this.send({ type: "cycle_model", direction });
		return this.getData(response);
	}

	/**
	 * Get list of available models.
	 */
	async getAvailableModels(): Promise<ModelInfo[]> {
		const response = await this.send({ type: "get_available_models" });
		return this.getData<{ models: ModelInfo[] }>(response).models;
	}

	/**
	 * Set thinking level.
	 *
	 * `scope: "turn"` changes only this session's level without rewriting the model's remembered
	 * level; it throws when the active model does not support the requested level, and the
	 * session keeps the level it already had.
	 */
	async setThinkingLevel(level: ThinkingLevel, options?: { scope?: "turn" }): Promise<void> {
		const response = await this.send({ type: "set_thinking_level", level, scope: options?.scope });
		if (!response.success) {
			throw new Error((response as Extract<RpcResponse, { success: false }>).error);
		}
	}

	/**
	 * Cycle thinking level.
	 */
	async cycleThinkingLevel(): Promise<{ level: ThinkingLevel } | null> {
		const response = await this.send({ type: "cycle_thinking_level" });
		return this.getData(response);
	}

	/**
	 * Get list of available thinking levels for the current model.
	 */
	async getAvailableThinkingLevels(): Promise<ThinkingLevel[]> {
		const response = await this.send({ type: "get_available_thinking_levels" });
		return this.getData<{ levels: ThinkingLevel[] }>(response).levels;
	}

	/**
	 * The level a model runs at in this session (the current one when it is active, otherwise what a
	 * switch to it would restore), where that level comes from, and the levels the model supports.
	 */
	async getModelThinkingLevel(
		provider: string,
		modelId: string,
	): Promise<{ level: ThinkingLevel; source: ThinkingLevelSource; availableLevels: ThinkingLevel[] }> {
		const response = await this.send({ type: "get_model_thinking_level", provider, modelId });
		return this.getData(response);
	}

	/**
	 * Turn ChatGPT Subscription fast mode (the `priority` service tier) on or off for the active model.
	 *
	 * The choice is remembered per model, so a later session on the same model starts the same
	 * way. Throws when the request is refused: a non-Codex model, or an active `:priority` model
	 * pin that fast mode must not undo.
	 */
	async setFastMode(
		enabled: boolean,
	): Promise<{ enabled: boolean; serviceTier: ServiceTier; provider: string; modelId: string }> {
		const response = await this.send({ type: "set_fast_mode", enabled });
		return this.getData(response);
	}

	/** Current fast-mode state and the service tier requests would carry. */
	async getFastMode(): Promise<{ enabled: boolean; serviceTier: ServiceTier | null }> {
		const response = await this.send({ type: "get_fast_mode" });
		return this.getData(response);
	}

	/**
	 * Set steering mode.
	 */
	async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.send({ type: "set_steering_mode", mode });
	}

	/**
	 * Set follow-up mode.
	 */
	async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.send({ type: "set_follow_up_mode", mode });
	}

	/**
	 * Compact session context.
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		const response = await this.send({ type: "compact", customInstructions });
		return this.getData(response);
	}

	/**
	 * Set auto-compaction enabled/disabled.
	 */
	async setAutoCompaction(enabled: boolean): Promise<void> {
		await this.send({ type: "set_auto_compaction", enabled });
	}

	/**
	 * Set auto-retry enabled/disabled.
	 */
	async setAutoRetry(enabled: boolean): Promise<void> {
		await this.send({ type: "set_auto_retry", enabled });
	}

	/**
	 * Abort in-progress retry.
	 */
	async abortRetry(): Promise<void> {
		await this.send({ type: "abort_retry" });
	}

	/**
	 * Give this single-session process its fallback chain before the first turn (`set_retry_fallback`).
	 * Requires the `retry_fallback_command` capability.
	 */
	async setRetryFallback(retryFallback: SessionRetryFallbackProfile): Promise<void> {
		await this.send({ type: "set_retry_fallback", retryFallback });
	}

	/**
	 * Execute a bash command.
	 */
	async bash(
		command: string,
		options?: { excludeFromContext?: boolean; executionId?: string; operations?: Record<string, unknown> },
	): Promise<BashResult> {
		const response = await this.send({
			type: "bash",
			command,
			excludeFromContext: options?.excludeFromContext,
			executionId: options?.executionId,
			operations: options?.operations,
		});
		return this.getData(response);
	}

	async navigateTree(
		targetId: string,
		options?: {
			intent?: "select" | "resume";
			summarize?: boolean;
			customInstructions?: string;
			replaceInstructions?: boolean;
			label?: string;
			expectedLeafId?: string;
		},
	): Promise<{
		cancelled: boolean;
		leafId: string | null;
		editorText?: string;
		aborted?: boolean;
		summaryEntry?: unknown;
	}> {
		const response = await this.send({ type: "navigate_tree", targetId, ...options });
		return this.getData(response);
	}

	/**
	 * Abort running bash command.
	 */
	async abortBash(): Promise<void> {
		await this.send({ type: "abort_bash" });
	}

	async cleanupBashOutput(path: string): Promise<void> {
		await this.send({ type: "cleanup_bash_output", path });
	}

	/**
	 * Get session statistics.
	 */
	async getSessionStats(): Promise<SessionStats> {
		const response = await this.send({ type: "get_session_stats" });
		return this.getData(response);
	}

	/** Which file a message's path means, by the engine's one rule (senpi#3415). */
	async resolvePath(path: string): Promise<ResolvedMessagePath> {
		const response = await this.send({ type: "resolve_path", path });
		return this.getData(response);
	}
	/**
	 * Export session to HTML.
	 */
	async exportHtml(outputPath?: string, themeName?: string): Promise<{ path: string }> {
		const response = await this.send({ type: "export_html", outputPath, themeName });
		return this.getData(response);
	}

	async exportJsonl(outputPath?: string): Promise<{ path: string }> {
		const response = await this.send({ type: "export_jsonl", outputPath });
		return this.getData(response);
	}

	/**
	 * Switch to a different session file.
	 * @returns Object with `cancelled: true` if an extension cancelled the switch
	 */
	async switchSession(sessionPath: string, options?: { cwdOverride?: string }): Promise<{ cancelled: boolean }> {
		const response = await this.send({ type: "switch_session", sessionPath, cwdOverride: options?.cwdOverride });
		return this.getData(response);
	}

	/**
	 * Fork from a specific message.
	 * @returns Object with `text` (the message text) and `cancelled` (if extension cancelled)
	 */
	async fork(
		entryId: string,
		options?: { position?: "before" | "at" },
	): Promise<{ text: string; cancelled: boolean }> {
		const response = await this.send({ type: "fork", entryId, position: options?.position });
		return this.getData(response);
	}

	/**
	 * Clone the current active branch into a new session.
	 * @returns Object with `cancelled: true` if an extension cancelled the clone
	 */
	async clone(): Promise<{ cancelled: boolean }> {
		const response = await this.send({ type: "clone" });
		return this.getData(response);
	}

	/**
	 * Get messages available for forking.
	 */
	async getForkMessages(): Promise<Array<{ entryId: string; text: string }>> {
		const response = await this.send({ type: "get_fork_messages" });
		return this.getData<{ messages: Array<{ entryId: string; text: string }> }>(response).messages;
	}

	/**
	 * Get session entries in append order, optionally only those after the `since` entry id. Pass `page`
	 * (`limit` and/or `maxBytes`) to read a long history in bounded pages: repeat with `since: nextSince`
	 * until `hasMore` is false. An unpaged read of a history too large for one answer fails with
	 * `response_too_large`.
	 */
	async getEntries(
		since?: string,
		page?: { readonly limit?: number; readonly maxBytes?: number },
	): Promise<{ entries: SessionEntry[]; leafId: string | null; hasMore?: boolean; nextSince?: string }> {
		const response = await this.send({ type: "get_entries", since, ...page });
		return this.getData<{ entries: SessionEntry[]; leafId: string | null; hasMore?: boolean; nextSince?: string }>(
			response,
		);
	}

	/**
	 * Get the session entry tree.
	 */
	async getTree(): Promise<{ tree: SessionTreeNode[]; leafId: string | null }> {
		const response = await this.send({ type: "get_tree" });
		return this.getData<{ tree: SessionTreeNode[]; leafId: string | null }>(response);
	}

	/**
	 * Replace an assistant response with an edited copy (branches to the target's parent and appends
	 * the copy as the new leaf). Pass the `leafId` you last observed as `expectedLeafId` so a stale
	 * edit is refused with `errorCode: "stale_leaf"` instead of rewriting a conversation another client
	 * moved. Failures reject with an {@link RpcCommandError} carrying the typed `errorCode`.
	 */
	async editAssistantMessage(
		entryId: string,
		text: string,
		options: { expectedLeafId?: string; summarize?: boolean; customInstructions?: string } = {},
	): Promise<EditAssistantMessageResult> {
		const response = await this.send({
			type: "edit_assistant_message",
			entryId,
			text,
			expectedLeafId: options.expectedLeafId,
			summarize: options.summarize,
			customInstructions: options.customInstructions,
		});
		return this.getData<EditAssistantMessageResult>(response);
	}

	/**
	 * Replace a user prompt without starting a turn. Address the message by entryId and pass the
	 * separately observed leafId as expectedLeafId. Refusals reject with RpcCommandError.
	 */
	async editUserMessage(
		entryId: string,
		text: string,
		options: { expectedLeafId?: string; summarize?: boolean; customInstructions?: string } = {},
	): Promise<EditUserMessageResult> {
		const response = await this.send({
			type: "edit_user_message",
			entryId,
			text,
			expectedLeafId: options.expectedLeafId,
			summarize: options.summarize,
			customInstructions: options.customInstructions,
		});
		return this.getData<EditUserMessageResult>(response);
	}

	/**
	 * Get text of last assistant message.
	 */
	async getLastAssistantText(): Promise<string | null> {
		const response = await this.send({ type: "get_last_assistant_text" });
		return this.getData<{ text: string | null }>(response).text;
	}

	/**
	 * Set the session display name.
	 */
	async setSessionName(name: string): Promise<void> {
		await this.send({ type: "set_session_name", name });
	}

	/**
	 * Archive or unarchive the session; the flag is stored in its session file.
	 */
	async setSessionArchived(archived: boolean): Promise<void> {
		await this.send({ type: "set_session_archived", archived });
	}

	/**
	 * Mark the session Done or reopen it; the flag and how it was reached (`by`) are stored in its session file.
	 */
	async setSessionSettled(settled: boolean, by?: ThreadSettledBy): Promise<void> {
		await this.send({ type: "set_session_settled", settled, ...(by !== undefined ? { by } : {}) });
	}

	/**
	 * Report that the user started typing a draft, so a first-activity prompt-cache prewarm can run (senpi#3859).
	 */
	async recordDraftActivity(): Promise<void> {
		await this.send({ type: "record_user_activity", kind: "draft" });
	}

	async importJsonl(inputPath: string, cwdOverride?: string): Promise<{ cancelled: boolean }> {
		const response = await this.send({ type: "import_jsonl", inputPath, cwdOverride });
		return this.getData(response);
	}

	/**
	 * Get all messages in the session.
	 */
	async getMessages(): Promise<AgentMessage[]> {
		const response = await this.send({ type: "get_messages" });
		return this.getData<{ messages: AgentMessage[] }>(response).messages;
	}

	/**
	 * Fetch one media block that arrived as an `image_ref` placeholder.
	 *
	 * `contentIndex` is the index inside the tool result's `content` array carried by
	 * the placeholder's `ref`. Rejects with `media_not_found` when the tool call is
	 * unknown or the index does not point at an image block.
	 */
	async getMedia(toolCallId: string, contentIndex: number): Promise<ImageContent> {
		const response = await this.send({ type: "get_media", toolCallId, contentIndex });
		return this.getData<{ toolCallId: string; contentIndex: number; content: ImageContent }>(response).content;
	}

	/**
	 * Get available commands (extension commands, prompt templates, skills).
	 */
	async getCommands(): Promise<RpcSlashCommand[]> {
		const response = await this.send({ type: "get_commands" });
		return this.getData<{ commands: RpcSlashCommand[] }>(response).commands;
	}

	/** Invoke one extension-owned RPC request handler and return its structured result. */
	async requestExtension<T = unknown>(name: string, data?: unknown): Promise<T> {
		const response = await this.send({
			type: "extension_request",
			name,
			...(data === undefined ? {} : { data }),
		});
		return this.getData<T>(response);
	}

	/** Read the session's live background set: detached eval cells and background bash sessions (senpi#7862). */
	async listBackground(): Promise<RpcBackgroundSet> {
		return this.getData<RpcBackgroundSet>(await this.send({ type: "list_background" }));
	}

	/**
	 * Read an extension's observable state without attaching (senpi#7107). Without `sessionId` the host's oldest loaded
	 * session answers, and only a handler registered with `observe: "device"` may.
	 */
	async readExtensionState<T = unknown>(
		name: string,
		options: { data?: unknown; sessionId?: string } = {},
	): Promise<T> {
		const response = await this.send({
			type: "read_extension_state",
			name,
			observe: true,
			...(options.data === undefined ? {} : { data: options.data }),
			...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
		});
		return this.getData<T>(response);
	}

	/** Read live and recently settled eval cells without a model tool call. */
	async listEvalCells(): Promise<RpcEvalCell[]> {
		return this.getData<RpcEvalCell[]>(await this.send({ type: "eval_cells.list" }));
	}

	/** Read a bounded UTF-8 output tail; the host caps tailBytes at 64 KiB. */
	async peekEvalCell(cellId: string, tailBytes?: number): Promise<RpcEvalCellSnapshot> {
		return this.getData<RpcEvalCellSnapshot>(
			await this.send({ type: "eval_cells.peek", cellId, ...(tailBytes === undefined ? {} : { tailBytes }) }),
		);
	}

	/** Stop a session-owned cell and return its confirmed terminal snapshot. */
	async stopEvalCell(cellId: string): Promise<RpcEvalCellSnapshot> {
		return this.getData<RpcEvalCellSnapshot>(await this.send({ type: "eval_cells.stop", cellId }));
	}

	/** Every provider the session can sign in to, with its auth status and stored sign-in `loginId`; never a credential. */
	async getAuthProviders(): Promise<RpcAuthProvidersAnswer> {
		return this.getData<RpcAuthProvidersAnswer>(await this.send({ type: "get_auth_providers" }));
	}

	/**
	 * Sign the provider (or its one `slotId` account) out. With `expectedLoginId` the engine refuses `stale_login` unless
	 * the stored sign-in still carries that id; a linked sign-in store refuses `linked_signin`.
	 */
	async logout(
		provider: string,
		options: { slotId?: string; expectedLoginId?: string } = {},
	): Promise<RpcLogoutAnswer> {
		return this.getData<RpcLogoutAnswer>(await this.send({ type: "logout", provider, ...options }));
	}

	/** List safe metadata for the named provider's configured account slots. */
	async getProviderAccounts(provider: string): Promise<RpcProviderAccount[]> {
		const response = await this.send({ type: "get_provider_accounts", provider });
		return this.getData<{ accounts: RpcProviderAccount[] }>(response).accounts;
	}

	/**
	 * Re-run the sign-in connection test on one Claude subscription account and return the stored `check`. Hosts
	 * advertising `provider_account_test` answer it; other providers fail with `unsupported_provider`.
	 */
	async testProviderAccount(provider: string, name: string): Promise<NonNullable<RpcProviderAccount["check"]>> {
		const response = await this.send({ type: "test_provider_account", provider, name });
		return this.getData<{ check: NonNullable<RpcProviderAccount["check"]> }>(response).check;
	}

	/** Pin a provider account for future session-affine requests, or clear the pin. */
	async pinProviderAccount(provider: string, name: string | null): Promise<void> {
		await this.send({ type: "account_pin", provider, name });
	}

	/** Set the order the provider's accounts are tried in after a pin, or clear it with null. */
	async orderProviderAccounts(provider: string, names: string[] | null): Promise<void> {
		await this.send({ type: "account_order", provider, names });
	}

	/**
	 * Remove a persisted provider account slot. Environment slots are read-only. `notice` is set when the account was
	 * removed but something could not be cleaned up (a Claude CLI sign-out that could not run, a malformed slot).
	 */
	async removeProviderAccount(
		provider: string,
		name: string,
	): Promise<{ notice?: string; next?: { name: string } | null }> {
		const data = this.getData<{ notice?: string; next?: { name: string } | null } | undefined>(
			await this.send({ type: "account_remove", provider, name }),
		);
		return {
			...(data?.notice === undefined ? {} : { notice: data.notice }),
			...(data?.next === undefined ? {} : { next: data.next }),
		};
	}

	/** Reset one account's local health on a host advertising `account_reset`; rejects with RpcCommandError on failure. */
	async resetProviderAccount(provider: string, name: string): Promise<void> {
		this.getData(await this.send({ type: "account_reset", provider, name }));
	}

	// =========================================================================
	// Helpers
	// =========================================================================

	/**
	 * Wait for agent to become idle (no streaming).
	 * Resolves on agent_idle: agent_settled can arrive while extension agent_settled handlers still run (omo#11419).
	 */
	waitForIdle(timeout = 60000): Promise<void> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				unsubscribe();
				reject(new Error(`Timeout waiting for agent to become idle. Stderr: ${this.stderr}`));
			}, timeout);

			const unsubscribe = this.onEvent((event) => {
				if (event.type === "agent_idle") {
					clearTimeout(timer);
					unsubscribe();
					resolve();
				}
			});
		});
	}

	/**
	 * Collect events until agent becomes idle.
	 */
	collectEvents(timeout = 60000): Promise<JsonAgentSessionEvent[]> {
		return new Promise((resolve, reject) => {
			const events: JsonAgentSessionEvent[] = [];
			const timer = setTimeout(() => {
				unsubscribe();
				reject(new Error(`Timeout collecting events. Stderr: ${this.stderr}`));
			}, timeout);

			const unsubscribe = this.onEvent((event) => {
				if (
					isProviderAccountEvent(event) ||
					event.type === "extension_event" ||
					event.type === "bash_start" ||
					event.type === "bash_end" ||
					event.type === "extension_ui_request" ||
					event.type === "secret_input_settled" ||
					// Connection-level, not part of the agent's event stream.
					event.type === "session_replaced" ||
					event.type === "session_parked" ||
					event.type === "session_released" ||
					event.type === "session_archived_changed" ||
					event.type === "session_settled_changed" ||
					event.type === "queued" ||
					event.type === "socket_closing" ||
					event.type === "message_tool_arguments_reset"
				)
					return;
				events.push(event);
				if (event.type === "agent_idle") {
					clearTimeout(timer);
					unsubscribe();
					resolve(events);
				}
			});
		});
	}

	/**
	 * Send prompt and wait for completion, returning all events.
	 */
	async promptAndWait(message: string, images?: ImageContent[], timeout = 60000): Promise<JsonAgentSessionEvent[]> {
		const eventsPromise = this.collectEvents(timeout);
		await this.prompt(message, images ? { images } : undefined);
		return eventsPromise;
	}

	// =========================================================================
	// Internal
	// =========================================================================

	private handleLine(line: string): void {
		try {
			const data = JSON.parse(line);
			if (handleRpcReply(data, this.pendingRequests, this.admissions, this.unawaitedReplies)) return;
			this.admissions.receive(data);

			if (data.type === "queued" && typeof data.for_request === "string")
				this.pendingRequests.get(data.for_request)?.onQueued?.(data.position);

			// Otherwise it's an event. During open_session, retain tagged events until
			// the response establishes the lease so startup hooks are not lost.
			if (typeof data.sessionId === "string" && data.sessionId !== this.sessionId) {
				if (this.pendingOpenSession) {
					const bytes = Buffer.byteLength(line);
					this.pendingSessionEvents.push({ sessionId: data.sessionId, event: data as RpcClientEvent, bytes });
					this.pendingSessionEventBytes += bytes;
					while (
						this.pendingSessionEvents.length > MAX_PENDING_SESSION_EVENTS ||
						this.pendingSessionEventBytes > MAX_PENDING_SESSION_EVENT_BYTES
					) {
						const oldest = this.pendingSessionEvents.shift();
						if (!oldest) break;
						this.pendingSessionEventBytes -= oldest.bytes;
					}
				}
				return;
			}
			// Iterate a snapshot so listeners that unsubscribe during dispatch
			// do not cause later listeners to miss this event.
			for (const listener of [...this.eventListeners]) {
				listener(data as RpcClientEvent);
			}
		} catch {
			// Ignore non-JSON lines
		}
	}

	private flushPendingSessionEvents(): void {
		const pending = this.pendingSessionEvents;
		this.pendingSessionEvents = [];
		this.pendingSessionEventBytes = 0;
		for (const { sessionId, event } of pending) {
			if (sessionId !== this.sessionId) continue;
			for (const listener of [...this.eventListeners]) listener(event);
		}
	}

	private createProcessExitError(code: number | null, signal: NodeJS.Signals | null): Error {
		return new Error(`Agent process exited (code=${code} signal=${signal}). Stderr: ${this.stderr}`);
	}

	private notifyDisconnect(error: RpcTransportGoneError): void {
		this.admissions.clear();
		this.rejectPendingRequests(error);
		if (!this.disconnectNotified && !this.stopping) {
			this.disconnectNotified = true;
			this.options.onDisconnect?.(error);
		}
	}

	private rejectPendingRequests(error: Error): void {
		for (const pending of this.pendingRequests.values()) {
			pending.onReject?.(error);
			pending.reject(error);
		}
		this.pendingRequests.clear();
	}

	private async send(
		command: RpcCommandBody | RpcExtensionUIResponse | RpcExtensionUIProgress,
		route = true,
		hooks?: { onResponse?: (response: RpcResponse) => void; onReject?: (error: Error) => void },
		expectResponse = true,
	): Promise<RpcResponse> {
		const childProcess = this.process;
		const stream = this.socket ?? childProcess?.stdin;
		if (!stream) {
			throw new RpcTransportGoneError();
		}
		if (this.exitError) {
			throw this.exitError;
		}
		if (childProcess?.exitCode !== null && childProcess?.exitCode !== undefined) {
			const error = this.createProcessExitError(childProcess.exitCode, childProcess.signalCode);
			this.exitError = error;
			throw error;
		}
		if (stream.destroyed || !stream.writable) {
			const error = new RpcTransportGoneError();
			this.notifyDisconnect(error);
			throw error;
		}

		// Extension-UI replies and progress carry the host's request id; never mint one.
		const ownId =
			command.type === "extension_ui_response" || command.type === "extension_ui_progress" ? command.id : undefined;
		const id = ownId ?? `req_${++this.requestId}`;
		const fullCommand = {
			...command,
			...(route && this.sessionId && !("sessionId" in command) ? { sessionId: this.sessionId } : {}),
			...(ownId === undefined ? { id } : {}),
			...(this.socket && this.originHost ? { [ORIGIN_HOST_INSTANCE_FIELD]: this.originHost } : {}),
		} as RpcCommand;

		if (!expectResponse) {
			this.unawaitedReplies.note(id);
			stream.write(serializeJsonLine(fullCommand));
			return Promise.resolve({ type: "response", command: command.type, success: true } as RpcResponse);
		}
		const sessionId = "sessionId" in fullCommand ? fullCommand.sessionId : undefined;
		return new Promise((resolve, reject) => {
			const timeoutMessage = () => `Timeout waiting for response to ${command.type}. Stderr: ${this.stderr}`;
			let promptCap: ReturnType<typeof setTimeout> | undefined;
			let promptReceived = false;
			const expire = (timeoutError: Error) => {
				this.requestExpired = true;
				clearTimeout(promptCap);
				const pending = this.pendingRequests.get(id);
				this.pendingRequests.delete(id);
				pending?.onReject?.(timeoutError);
				reject(timeoutError);
			};
			const deadline = armRequestDeadline(
				command.type === "prompt" && sessionId === this.sessionId && this.isCompacting()
					? PROMPT_COMPACTION_DEADLINE_MS
					: requestDeadlineMs(command),
				timeoutMessage,
				expire,
			);
			// Compaction events extend a prompt's wait, but never past this cap from when it was sent.
			if (command.type === "prompt") {
				promptCap = setTimeout(() => {
					deadline.clear();
					expire(new RpcRequestTimeoutError(timeoutMessage()));
				}, PROMPT_ACK_MAX_WAIT_MS);
			}

			this.pendingRequests.set(id, {
				sessionId,
				resolve: (response) => {
					deadline.clear();
					clearTimeout(promptCap);
					resolve(response);
				},
				reject: (error) => {
					deadline.clear();
					clearTimeout(promptCap);
					reject(error);
				},
				...(command.type === "prompt"
					? {
							onCompaction: (compacting: boolean) =>
								compacting
									? deadline.extend(PROMPT_COMPACTION_DEADLINE_MS, timeoutMessage)
									: promptReceived
										? deadline.extend(PROMPT_AFTER_QUEUED_DEADLINE_MS, promptStalledMessage)
										: deadline.extend(REQUEST_DEADLINE_MS, timeoutMessage),
							// The host received the prompt: its preflight may outlive the plain request deadline (senpi#2871).
							// A compaction's own wait is longer: the acknowledgement must never shorten it.
							onQueued: () => {
								promptReceived = true;
								if (!this.isCompacting())
									deadline.extend(PROMPT_AFTER_QUEUED_DEADLINE_MS, promptStalledMessage);
							},
						}
					: {}),
				...(command.type === "open_session"
					? {
							onQueued: (position: unknown) =>
								deadline.extend(OPEN_AFTER_QUEUED_DEADLINE_MS, () => openStalledMessage(position)),
						}
					: {}),
				...(hooks?.onResponse ? { onResponse: hooks.onResponse } : {}),
				...(hooks?.onReject ? { onReject: hooks.onReject } : {}),
			});

			try {
				stream.write(serializeJsonLine(fullCommand));
			} catch (error: unknown) {
				const writeError = error instanceof Error ? error : new Error(String(error));
				const pending = this.pendingRequests.get(id);
				this.pendingRequests.delete(id);
				pending?.onReject?.(writeError);
				pending?.reject(writeError);
			}
		});
	}

	private getData<T>(response: RpcResponse): T {
		if (!response.success) {
			const errorResponse = response as Extract<RpcResponse, { success: false }>;
			if (errorResponse.errorCode === "missing_session_cwd" && errorResponse.errorData) {
				throw new MissingSessionCwdError(
					errorResponse.errorData as ConstructorParameters<typeof MissingSessionCwdError>[0],
				);
			}
			throw new RpcCommandError(errorResponse.error, errorResponse.errorCode, errorResponse.errorData);
		}
		// Type assertion: we trust response.data matches T based on the command sent.
		// This is safe because each public method specifies the correct T for its command.
		const successResponse = response as Extract<RpcResponse, { success: true; data: unknown }>;
		return successResponse.data as T;
	}
}
