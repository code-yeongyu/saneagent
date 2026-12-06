import { createInterface } from "node:readline";
import { type ChildProcess, spawn } from "node:child_process";
import { AcpByteFrames } from "./byte-frames.ts";
import { type AcpClock, atAcpCutoff } from "./settlement-clock.ts";

/** A permission option offered by the agent for a `session/request_permission` request. */
export interface AcpPermissionOption {
	readonly optionId: string;
	readonly name?: string;
	readonly kind?: string;
}

/** What the client answers a `session/request_permission` request with: a selected option, or no selection at all. */
export type AcpPermissionDecision =
	| { readonly outcome: "selected"; readonly optionId: string }
	| { readonly outcome: "cancelled" };

/**
 * Usage reported by a `usage_update` session update. `used` and `size` are the ACP v1 standard
 * fields; the token counts are a `_meta` vendor extension some agents send alongside them.
 */
export interface AcpUsage {
	readonly used?: number;
	readonly size?: number;
	readonly promptTokens?: number;
	readonly completionTokens?: number;
	readonly totalTokens?: number;
}

/** The final state of one `session/prompt` turn plus what the client collected while it ran. */
export interface AcpPromptOutcome {
	readonly stopReason: string;
	readonly content: string;
	readonly usage: AcpUsage;
}

/** Client-side policy that turns an agent permission request into an answer. */
export type AcpPermissionPolicy = (
	sessionId: string,
	options: readonly AcpPermissionOption[],
) => Promise<AcpPermissionDecision>;

/** Chooses the first option whose kind starts with "allow"; answers "cancelled" when none qualifies. */
export const allowFirstPolicy: AcpPermissionPolicy = async (_sessionId, options) => {
	const allowed = options.find((option) => (option.kind ?? "").startsWith("allow"));
	return allowed === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: allowed.optionId };
};

/**
 * Declines every permission request by selecting the agent's reject-kind option
 * (reject_once / reject_always); answers "cancelled" when the agent offers none.
 * Use for read-only agents or untrusted servers.
 */
export const rejectPolicy: AcpPermissionPolicy = async (_sessionId, options) => {
	const rejected = options.find((option) => (option.kind ?? "").startsWith("reject"));
	return rejected === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: rejected.optionId };
};

/** Upper bound on agent message text collected during one `session/prompt` turn. */
export const MAX_AGENT_MESSAGE_CHARS = 1_000_000;
const TRUNCATION_MARKER = "\n[ACP agent message truncated at 1,000,000 characters]";

/** One `session/update` body (ACP v1 `SessionUpdate`), as the agent sent it. */
export interface AcpSessionUpdate {
	readonly sessionUpdate?: string;
	readonly content?: { text?: string; type?: unknown };
	readonly messageId?: unknown;
	/** ACP v1 `tool_call` / `tool_call_update` fields: the title travels with the call, later updates carry its status. */
	readonly toolCallId?: string;
	readonly title?: string;
	readonly status?: string;
	/** ACP v1 `usage_update` fields. */
	readonly used?: number;
	readonly size?: number;
	readonly _meta?: {
		promptTokens?: number;
		completionTokens?: number;
		totalTokens?: number;
	};
}

export interface AcpClientOptions {
	/** Command to launch, split exactly as spawned; never shell-evaluated. */
	readonly command: readonly string[];
	/** Working directory the child inherits. */
	readonly cwd?: string;
	/** Environment the child inherits; omit to pass nothing through. */
	readonly env?: NodeJS.ProcessEnv;
	readonly initializeTimeoutMs?: number;
	readonly promptTimeoutMs?: number;
	/** Answers agent permission requests; defaults to rejecting them. */
	readonly permissionPolicy?: AcpPermissionPolicy;
	readonly settlement?: AcpSettlementOptions;
}

export interface AcpSettlementOptions {
	readonly clock: AcpClock;
	readonly cutoff: number;
	readonly signal?: AbortSignal;
	readonly rawFrameLimit?: number;
	readonly collectGeneric?: boolean;
	readonly beforeSpawn?: () => void;
	readonly onSpawn?: () => void;
	readonly onMatchingUpdate: (update: AcpSessionUpdate) => void;
	readonly onPromptResult: (stop: string) => void;
	readonly onFault: (cause: AcpSettlementFault) => void;
	readonly onWriteFault?: (receipt: { readonly direction: "peer-reply" | "local"; readonly code: string }) => void;
}

export type AcpSettlementFault =
	| "wire_corrupt"
	| "raw_frame_limit"
	| "malformed_rpc_response"
	| "observer_failure"
	| "cleanup_unconfirmed";

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	cancelTimer: () => void;
	readonly detach?: () => void;
	readonly method: string;
	readonly cutoff: number;
	readonly timeoutMs: number;
	receiving: boolean;
	send: "reserved" | "writing" | "sent";
	response?: RpcDisposition;
}

type RpcDisposition =
	| { readonly kind: "result"; readonly value: unknown }
	| { readonly kind: "error"; readonly error: AcpError };

export class AcpError extends Error {
	readonly code: number | undefined;
	constructor(message: string, code: number | undefined) {
		super(message);
		this.name = "AcpError";
		this.code = code;
	}
}

/** A deadline observed by the client, not a JSON-RPC error returned by the peer. */
export class AcpTimeoutError extends AcpError {
	readonly operation: string;
	readonly timeoutMs: number;

	constructor(operation: string, timeoutMs: number) {
		super(`${operation} timed out after ${Math.round(timeoutMs)}ms`, undefined);
		this.name = "AcpTimeoutError";
		this.operation = operation;
		this.timeoutMs = timeoutMs;
	}
}

export class AcpMalformedResponseError extends AcpError {
	constructor() {
		super("ACP received a malformed correlated response", undefined);
		this.name = "AcpMalformedResponseError";
	}
}

const retainedChildren = new Set<ChildProcess>();
const unconfirmedChildren = new Set<ChildProcess>();

export function hasUnconfirmedAcpChild(): boolean {
	return unconfirmedChildren.size > 0;
}

/**
 * One JSON-RPC conversation with an ACP agent process over stdio.
 * Owns the child process for its whole lifetime; `stop()` is the only path that
 * reaps it, so callers must route abort signals and finally-blocks through it.
 */
export class AcpClient {
	readonly #options: AcpClientOptions;
	readonly #pending = new Map<number, PendingRequest>();
	readonly #pendingPermissions = new Set<{ readonly sessionId: string; readonly cancel: () => void }>();
	readonly #cancelledSessions = new Set<string>();
	#child: ChildProcess | undefined;
	#nextId = 1;
	#stopped = false;
	#stopOperation: Promise<void> | undefined;
	#exitAt: number | undefined;
	#exitWaiters = new Set<() => void>();
	#spawned = false;
	#promptClosed = false;
	#writerClosed = false;
	#writeFault: AcpError | undefined;
	#taggedWriteFault = false;
	#writeSequence = 0;
	#forced = false;

	constructor(options: AcpClientOptions) {
		this.#options = options;
	}

	async start(): Promise<{ readonly protocolVersion: number }> {
		if (this.#child !== undefined) throw new AcpError("ACP client already started", undefined);
		const [command, ...args] = this.#options.command;
		if (command === undefined || command.length === 0) throw new AcpError("ACP command is empty", undefined);
		let child: ChildProcess;
		this.#options.settlement?.beforeSpawn?.();
		try {
			child = spawn(command, args, {
				cwd: this.#options.cwd,
				env: this.#options.env ?? {},
				stdio: ["pipe", "pipe", "ignore"],
			});
		} catch (error) {
			// Synchronous spawn failures (e.g. a NUL byte in the command) fail closed as AcpError
			// too, never as a raw TypeError escaping to the caller.
			this.#failure = `ACP child failed to start: ${errorMessage(error)}`;
			throw new AcpError(this.#failure, undefined);
		}
		this.#child = child;
		const settlement = this.#options.settlement;
		if (settlement !== undefined && child.pid !== undefined) {
			this.#spawned = true;
			retainedChildren.add(child);
		}
		child.on("error", (error) => {
			if (settlement !== undefined && this.#spawned) {
				this.#recordWriteFault(error);
				return;
			}
			this.#failure = `ACP child failed to start: ${errorMessage(error)}`;
			this.#failAllPending(new AcpError(this.#failure, undefined));
		});
		child.once("exit", (code, signal) => {
			if (settlement !== undefined) {
				this.#exitAt = settlement.clock.now();
				this.#writerClosed = true;
				retainedChildren.delete(child);
				unconfirmedChildren.delete(child);
				for (const waiter of this.#exitWaiters) waiter();
				return;
			}
			// A crash mid-turn must fail pending requests instead of leaving them to time out.
			this.#failure = `ACP agent exited${code !== null ? ` with code ${code}` : ` on ${signal ?? "unknown signal"}`}`;
			this.#failAllPending(new AcpError(this.#failure, undefined));
		});
		if (this.#spawned) settlement?.onSpawn?.();
		child.stdin?.on("error", (error) => {
			if (settlement !== undefined) {
				this.#recordWriteFault(error);
				return;
			}
			// Broken-pipe failures surface asynchronously on the stdin stream, outside every
			// try/catch around the write that caused them.
			this.#failure = `ACP stdin write failed: ${errorMessage(error)}`;
			this.#failAllPending(new AcpError(this.#failure, undefined));
		});
		if (settlement !== undefined) {
			const closeWriter = (): void => {
				this.#writerClosed = true;
			};
			child.stdin?.once("finish", closeWriter);
			child.stdin?.once("close", closeWriter);
		}
		const stdout = child.stdout;
		if (stdout === null) throw new AcpError("ACP child has no stdout pipe", undefined);
		if (settlement === undefined) {
			stdout.setEncoding("utf8");
			const lines = createInterface({ input: stdout });
			lines.on("line", (line) => this.#handleLine(line));
		} else {
			const frames = new AcpByteFrames(
				{
					active: () => !this.#forced && !this.#promptClosed,
					line: (line) => this.#handleLine(line),
					fault: (fault) => this.#wireFault(fault),
				},
				settlement.rawFrameLimit,
			);
			stdout.on("data", (bytes: Buffer) => frames.push(bytes));
			const ended = (error: Error): void => {
				frames.finish();
				for (const [id, pending] of this.#pending) {
					if (pending.receiving && !this.#expire(id, pending)) {
						const fault =
							this.#writeFault === undefined
								? new AcpError(error.message, undefined)
								: this.#unsentError(pending, this.#writeFault);
						this.#receive(id, pending, { kind: "error", error: fault });
					}
				}
			};
			stdout.once("end", () => ended(new Error("ACP stdout ended before a correlated response")));
			stdout.once("error", (error) => {
				this.#writerClosed = true;
				stdout.once("close", () => ended(error));
			});
		}
		const result = await this.#request(
			"initialize",
			// Boolean config values are supported; filesystem and terminal capabilities are not.
			{ protocolVersion: 1, clientCapabilities: { session: { configOptions: { boolean: {} } } } },
			this.#options.initializeTimeoutMs ?? 10_000,
		);
		if (!record(result) || result.protocolVersion !== 1) {
			throw new AcpError(
				`ACP agent negotiated protocol version ${String(record(result) ? result.protocolVersion : undefined)}; this client implements version 1 only`,
				undefined,
			);
		}
		return { protocolVersion: 1 };
	}

	async newSession(cwd: string): Promise<{ readonly sessionId: string }> {
		const result = await this.#request("session/new", { cwd, mcpServers: [] });
		if (!record(result) || typeof result.sessionId !== "string" || result.sessionId.trim().length === 0)
			throw new AcpError("session/new returned no sessionId", undefined);
		return { sessionId: result.sessionId };
	}

	/** Mode selection is advisory: agents that lack the mode ignore the notification. */
	setMode(sessionId: string, modeId: string): void {
		this.#send({ jsonrpc: "2.0", method: "session/set_mode", params: { sessionId, modeId } });
	}

	/**
	 * Sets one option the agent advertised in its `session/new` `configOptions` (ACP v1
	 * `session/set_config_option`), such as `model`, `thinking` or `max_turns`. Unlike a mode,
	 * an agent that cannot apply the value answers with a JSON-RPC error, which rejects here.
	 * A boolean value travels with `type: "boolean"`, as the spec requires of clients.
	 */
	async setConfigOption(
		sessionId: string,
		configId: string,
		value: string | boolean,
		timeoutMs?: number,
	): Promise<void> {
		await this.#request(
			"session/set_config_option",
			{ sessionId, configId, value, ...(typeof value === "boolean" ? { type: "boolean" as const } : {}) },
			timeoutMs,
		);
	}

	/**
	 * Runs one prompt turn. `onUpdate`, when given, receives every `session/update` as it
	 * arrives, while the turn is pending: an agent that works for minutes would otherwise
	 * show nothing until it settles.
	 */
	async prompt(
		sessionId: string,
		text: string,
		timeoutMs?: number,
		onUpdate?: (update: AcpSessionUpdate) => void,
	): Promise<AcpPromptOutcome> {
		this.#cancelledSessions.delete(sessionId);
		const chunks: string[] = [];
		const usage: {
			used?: number;
			size?: number;
			promptTokens?: number;
			completionTokens?: number;
			totalTokens?: number;
		} = {};
		let collected = 0;
		let truncated = false;
		const collect = (update: AcpSessionUpdate): void => {
			onUpdate?.(update);
			if (update.sessionUpdate === "agent_message_chunk") {
				const piece = update.content?.text;
				if (typeof piece !== "string" || truncated) return;
				collected += piece.length;
				if (collected > MAX_AGENT_MESSAGE_CHARS) {
					truncated = true;
					chunks.push(TRUNCATION_MARKER);
					return;
				}
				chunks.push(piece);
			} else if (update.sessionUpdate === "usage_update") {
				if (update.used !== undefined) usage.used = update.used;
				if (update.size !== undefined) usage.size = update.size;
				const meta = update._meta;
				if (meta?.promptTokens !== undefined) usage.promptTokens = meta.promptTokens;
				if (meta?.completionTokens !== undefined) usage.completionTokens = meta.completionTokens;
				if (meta?.totalTokens !== undefined) usage.totalTokens = meta.totalTokens;
			}
		};
		const settlement = this.#options.settlement;
		const collector = (update: AcpSessionUpdate, envelope: unknown): void => {
			if (settlement?.collectGeneric !== false || onUpdate !== undefined) collect(update);
			if (settlement !== undefined && envelope === sessionId && sessionId.trim().length > 0) {
				settlement.onMatchingUpdate(update);
			}
		};
		this.#sessionUpdateCollector = collector;
		const detach = (): void => {
			if (this.#sessionUpdateCollector === collector) this.#sessionUpdateCollector = undefined;
		};
		try {
			const result = await this.#request(
				"session/prompt",
				{ sessionId, prompt: [{ type: "text", text }] },
				timeoutMs ?? this.#options.promptTimeoutMs ?? 600_000,
				// The response frame ends the turn. Detaching there, not only in the finally below,
				// keeps an update the agent writes after it, even in the same stdout chunk, out of
				// the callback and the reply.
				detach,
			);
			return { stopReason: promptStop(result), content: chunks.join(""), usage };
		} finally {
			if (settlement === undefined) detach();
		}
	}

	cancel(sessionId: string, reason: string): void {
		this.#cancelledSessions.add(sessionId);
		for (const pending of this.#pendingPermissions) {
			if (pending.sessionId === sessionId) pending.cancel();
		}
		this.#send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId, reason } });
	}

	/**
	 * Ask the agent to settle, then reap the child. Sends `session/close` for the
	 * given session, waits briefly for the process to exit, and always kills the
	 * process so no half-alive agent outlives the client.
	 */
	async stop(sessionId?: string, deadline?: AbortSignal): Promise<void> {
		if (this.#options.settlement !== undefined) {
			this.#stopOperation ??= this.#stopSettled(this.#options.settlement, sessionId).finally(() => {
				// Cleanup has settled and no receive still owns these pipes. A descendant can
				// keep them open after its parent exits; waiting for EOF here defeats the cutoff.
				this.#child?.stdout?.destroy();
				this.#child?.stderr?.destroy();
			});
			return this.#stopOperation;
		}
		if (this.#stopped) return;
		this.#stopped = true;
		for (const pending of this.#pendingPermissions) pending.cancel();
		this.#failAllPending(new AcpError("ACP client stopped", undefined));
		const child = this.#child;
		if (child === undefined || child.pid === undefined) return;
		if (child.exitCode !== null || child.signalCode !== null) return;
		if (sessionId !== undefined && child.stdin !== undefined) {
			try {
				this.cancel(sessionId, "client finished");
				this.#send({ jsonrpc: "2.0", method: "session/close", params: { sessionId } });
			} catch {
				// A failed transport must never prevent reaping or mask the task's original error.
			}
		}
		const killAtDeadline = (): void => {
			child.kill("SIGKILL");
		};
		if (deadline?.aborted) killAtDeadline();
		else deadline?.addEventListener("abort", killAtDeadline, { once: true });
		const termTimer = setTimeout(() => {
			child.kill("SIGTERM");
		}, 1_000);
		const killTimer = setTimeout(() => {
			child.kill("SIGKILL");
		}, 5_000);
		await new Promise<void>((resolve) => {
			// resolve only after the exit event so the caller can rely on the child being reaped.
			child.once("exit", () => resolve());
			child.once("close", () => resolve());
			child.once("error", () => resolve());
		});
		deadline?.removeEventListener("abort", killAtDeadline);
		clearTimeout(termTimer);
		clearTimeout(killTimer);
	}

	async #stopSettled(options: AcpSettlementOptions, sessionId?: string): Promise<void> {
		this.#stopped = true;
		for (const pending of this.#pendingPermissions) pending.cancel();
		const child = this.#child;
		if (child === undefined || !this.#spawned || this.#exitAt !== undefined) return;
		const { clock, cutoff, signal } = options;
		const start = clock.now();
		const signalChild = (kind: NodeJS.Signals): void => {
			if (this.#exitAt !== undefined) return;
			try {
				child.kill(kind);
			} catch (error) {
				this.#recordWriteFault(error);
			}
		};
		if (sessionId !== undefined && !signal?.aborted && !this.#forced && !this.#writerClosed && start < cutoff) {
			try {
				this.#send({ jsonrpc: "2.0", method: "session/close", params: { sessionId } }, true);
			} catch (error) {
				this.#recordWriteFault(error);
			}
		}
		await new Promise<void>((resolve) => {
			let hard = Math.min(start + 5000, cutoff);
			const clear: (() => void)[] = [];
			let finished = false;
			const finish = (): void => {
				if (finished) return;
				finished = true;
				this.#exitWaiters.delete(finish);
				signal?.removeEventListener("abort", abort);
				for (const cancel of clear) cancel();
				if (this.#exitAt === undefined || this.#exitAt > hard + 1000) {
					if (this.#exitAt === undefined) unconfirmedChildren.add(child);
					options.onFault("cleanup_unconfirmed");
				}
				resolve();
			};
			const kill = (): void => signalChild("SIGKILL");
			const abort = (): void => {
				hard = Math.min(hard, clock.now());
				kill();
				clear.push(atAcpCutoff(clock, hard + 1000, finish));
			};
			this.#exitWaiters.add(finish);
			if (signal?.aborted || this.#forced) abort();
			else {
				signal?.addEventListener("abort", abort, { once: true });
				if (start + 1000 <= hard && clock.now() < hard) {
					clear.push(
						atAcpCutoff(clock, start + 1000, () => {
							if (clock.now() < hard) signalChild("SIGTERM");
						}),
					);
				}
				clear.push(atAcpCutoff(clock, hard, kill), atAcpCutoff(clock, hard + 1000, finish));
			}
		});
	}

	#sessionUpdateCollector: ((update: AcpSessionUpdate, sessionId: unknown) => void) | undefined;
	#failure: string | undefined;

	async #request(method: string, params: unknown, timeoutMs = 30_000, detach?: () => void): Promise<unknown> {
		if (this.#child === undefined || this.#child.stdin === undefined)
			throw new AcpError("ACP client not started", undefined);
		if (this.#failure !== undefined) throw new AcpError(this.#failure, undefined);
		const id = this.#nextId++;
		const settlement = this.#options.settlement;
		const cutoff =
			settlement === undefined ? Infinity : Math.min(settlement.cutoff, settlement.clock.now() + timeoutMs);
		return await new Promise((resolve, reject) => {
			const pending: PendingRequest = {
				resolve,
				reject,
				cancelTimer: () => {},
				detach,
				method,
				cutoff,
				timeoutMs,
				receiving: true,
				send: settlement === undefined ? "sent" : "reserved",
			};
			this.#pending.set(id, pending);
			if (settlement === undefined) {
				const timer = setTimeout(
					() => this.#finish(id, pending, new AcpTimeoutError(method, timeoutMs)),
					timeoutMs,
				);
				pending.cancelTimer = () => clearTimeout(timer);
			} else {
				pending.cancelTimer = atAcpCutoff(settlement.clock, cutoff, () => this.#expire(id, pending));
				if (this.#pending.get(id) !== pending) return;
			}
			try {
				this.#send({ jsonrpc: "2.0", id, method, params }, false, {
					start: () => {
						pending.send = "writing";
					},
					complete: (error) => {
						if (this.#pending.get(id) !== pending || this.#expire(id, pending)) return;
						if (error !== undefined) {
							this.#finish(id, pending, this.#unsentError(pending, error));
							return;
						}
						pending.send = "sent";
						this.#complete(id, pending);
					},
				});
			} catch (error) {
				const cause = error instanceof AcpError ? error : new AcpError(errorMessage(error), undefined);
				this.#finish(id, pending, this.#unsentError(pending, cause));
			}
		});
	}

	#send(
		message: Record<string, unknown>,
		cleanup = false,
		completion?: { readonly start: () => void; readonly complete: (error?: AcpError) => void },
	): void {
		if (this.#failure !== undefined) throw new AcpError(this.#failure, undefined);
		const stdin = this.#child?.stdin;
		if (stdin === null || stdin === undefined) throw new AcpError("ACP client not started", undefined);
		const frame = `${JSON.stringify(message)}\n`;
		const settlement = this.#options.settlement;
		if (settlement === undefined) {
			stdin.write(frame);
			return;
		}
		if (settlement.clock.now() >= settlement.cutoff) throw new AcpTimeoutError("ACP task", 0);
		if (
			(!cleanup && (this.#stopped || settlement.signal?.aborted)) ||
			this.#writerClosed ||
			this.#forced ||
			!stdin.writable
		) {
			throw this.#writeFault ?? new AcpError("ACP stdin is unavailable", undefined);
		}
		// Numeric IDs in the two directions are independent. A callback closes over its own write.
		const write = { sequence: ++this.#writeSequence, method: message.method, id: message.id };
		try {
			completion?.start();
			stdin.write(frame, (error) => {
				const fault = error == null ? undefined : this.#recordWriteFault(error, write);
				completion?.complete(fault);
			});
		} catch (error) {
			throw this.#recordWriteFault(error, write);
		}
	}

	#recordWriteFault(
		error: unknown,
		write?: { readonly sequence: number; readonly method: unknown; readonly id: unknown },
	): AcpError {
		this.#writerClosed = true;
		const code =
			record(error) && typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,60}$/.test(error.code)
				? error.code
				: "transport error";
		const direction = write === undefined ? "" : write.method === undefined ? " (peer reply)" : " (local frame)";
		const fault = new AcpError(`ACP stdin write failed: ${code}${direction}`, undefined);
		if (write !== undefined && !this.#taggedWriteFault) {
			this.#taggedWriteFault = true;
			this.#writeFault = fault;
			this.#options.settlement?.onWriteFault?.({
				direction: write.method === undefined ? "peer-reply" : "local",
				code,
			});
		} else this.#writeFault ??= fault;
		return fault;
	}

	#unsentError(pending: PendingRequest, error: AcpError): AcpError {
		if (
			this.#options.settlement === undefined ||
			pending.method !== "session/prompt" ||
			error instanceof AcpTimeoutError
		)
			return error;
		return new AcpError(`senpi:no-turn-retry:${error.message}`, error.code);
	}

	#expire(id: number, pending: PendingRequest): boolean {
		const settlement = this.#options.settlement;
		if (settlement === undefined || settlement.clock.now() < pending.cutoff) return false;
		const error =
			this.#writeFault ??
			(pending.send === "writing"
				? new AcpError("ACP send completion unresolved at cutoff", undefined)
				: new AcpTimeoutError(pending.method, pending.timeoutMs));
		this.#finish(id, pending, error instanceof AcpTimeoutError ? error : this.#unsentError(pending, error));
		return true;
	}

	#finish(id: number, pending: PendingRequest, error?: AcpError, value?: unknown): void {
		if (this.#pending.get(id) !== pending) return;
		this.#pending.delete(id);
		pending.cancelTimer();
		pending.detach?.();
		if (this.#options.settlement !== undefined && pending.method === "session/prompt") this.#promptClosed = true;
		if (error === undefined) pending.resolve(value);
		else pending.reject(error);
	}

	#receive(id: number, pending: PendingRequest, response: RpcDisposition): void {
		if (!pending.receiving || this.#expire(id, pending)) return;
		pending.receiving = false;
		pending.detach?.();
		const settlement = this.#options.settlement;
		if (settlement !== undefined && pending.method === "session/prompt") {
			this.#promptClosed = true;
			if (response.kind === "result") settlement.onPromptResult(promptStop(response.value));
			else if (response.error instanceof AcpMalformedResponseError) settlement.onFault("malformed_rpc_response");
		}
		pending.response = response;
		this.#complete(id, pending);
	}

	#complete(id: number, pending: PendingRequest): void {
		const response = pending.response;
		if (pending.send !== "sent" || response === undefined) return;
		if (response.kind === "result") this.#finish(id, pending, undefined, response.value);
		else this.#finish(id, pending, response.error);
	}

	#wireFault(fault: "wire_corrupt" | "raw_frame_limit"): void {
		const settlement = this.#options.settlement;
		if (settlement === undefined) return;
		const pendingPrompt = [...this.#pending.values()].some(
			(request) => request.method === "session/prompt" && request.receiving,
		);
		if (fault === "wire_corrupt" && !pendingPrompt && this.#sessionUpdateCollector !== undefined) return;
		settlement.onFault(fault);
		if (fault === "raw_frame_limit" || !pendingPrompt) {
			this.#forced = true;
			for (const [id, request] of this.#pending) {
				this.#finish(id, request, new AcpError("ACP stdout framing failed", undefined));
			}
		}
	}

	#failAllPending(error: Error): void {
		const cause = error instanceof AcpError ? error : new AcpError(error.message, undefined);
		for (const [id, pending] of this.#pending) this.#finish(id, pending, cause);
	}

	#handleLine(line: string): void {
		if (line.trim().length === 0) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			if (this.#sessionUpdateCollector !== undefined) this.#wireFault("wire_corrupt");
			return;
		}
		if (!record(parsed)) return;
		const message = parsed;
		const id = message.id;
		const pending = typeof id === "number" ? this.#pending.get(id) : undefined;
		const result = Object.hasOwn(message, "result");
		const refusal = Object.hasOwn(message, "error");
		const method = Object.hasOwn(message, "method");
		if (typeof id === "number" && pending !== undefined && (!method || result || refusal)) {
			this.#receive(id, pending, decodeResponse(message, { result, refusal, method }));
			return;
		}
		if (method && Object.hasOwn(message, "id") && !result && !refusal) {
			void this.#handleServerRequest(message);
			return;
		}
		const params = message.params;
		if (
			message.method !== "session/update" ||
			Object.hasOwn(message, "id") ||
			!record(params) ||
			!Object.hasOwn(params, "update") ||
			!record(params.update)
		)
			return;
		const settlement = this.#options.settlement;
		if (settlement !== undefined) {
			for (const [pendingId, request] of this.#pending) this.#expire(pendingId, request);
		}
		try {
			this.#sessionUpdateCollector?.(
				params.update as AcpSessionUpdate,
				Object.hasOwn(params, "sessionId") ? params.sessionId : undefined,
			);
		} catch (error) {
			if (settlement === undefined) throw error;
			this.#sessionUpdateCollector = undefined;
			settlement.onFault("observer_failure");
		}
	}

	async #handleServerRequest(message: Record<string, unknown>): Promise<void> {
		try {
			if (message.method === "session/request_permission") {
				const params = message.params as { sessionId?: string; options?: AcpPermissionOption[] } | undefined;
				const sessionId = params?.sessionId ?? "";
				let cancel!: () => void;
				const cancellation = new Promise<AcpPermissionDecision>((resolve) => {
					cancel = () => resolve({ outcome: "cancelled" });
				});
				const pending = { sessionId, cancel };
				this.#pendingPermissions.add(pending);
				try {
					const decision: AcpPermissionDecision =
						this.#stopped || this.#cancelledSessions.has(sessionId)
							? { outcome: "cancelled" }
							: await Promise.race([
									(this.#options.permissionPolicy ?? rejectPolicy)(sessionId, params?.options ?? []),
									cancellation,
								]).catch((error: unknown): AcpPermissionDecision => {
									if (this.#stopped || this.#cancelledSessions.has(sessionId)) return { outcome: "cancelled" };
									throw error;
								});
					// Cancellation can arrive after a policy settles but before its continuation runs.
					const outcome: AcpPermissionDecision =
						this.#stopped || this.#cancelledSessions.has(sessionId) ? { outcome: "cancelled" } : decision;
					this.#send({ jsonrpc: "2.0", id: message.id, result: { outcome } });
				} finally {
					this.#pendingPermissions.delete(pending);
				}
				return;
			}
			this.#send({
				jsonrpc: "2.0",
				id: message.id,
				error: { code: -32601, message: "ACP client does not handle this request" },
			});
		} catch (error) {
			// A throwing policy or a failed send must not become an unhandled rejection; answer
			// the request with a JSON-RPC error so the agent can settle it.
			if (this.#options.settlement !== undefined && this.#writerClosed) return;
			try {
				this.#send({
					jsonrpc: "2.0",
					id: message.id,
					error: { code: -32603, message: `ACP client failed to answer: ${errorMessage(error)}` },
				});
			} catch {
				// The child is already gone; its pending requests failed through #failure.
			}
		}
	}
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function promptStop(value: unknown): string {
	return record(value) && Object.hasOwn(value, "stopReason") && typeof value.stopReason === "string"
		? value.stopReason
		: "unknown";
}

function decodeResponse(
	message: Record<string, unknown>,
	members: {
		readonly result: boolean;
		readonly refusal: boolean;
		readonly method: boolean;
	},
): RpcDisposition {
	if (message.jsonrpc === "2.0" && !members.method && members.result !== members.refusal) {
		if (members.result) return { kind: "result", value: message.result };
		const error = message.error;
		if (
			record(error) &&
			Object.hasOwn(error, "code") &&
			Object.hasOwn(error, "message") &&
			typeof error.code === "number" &&
			Number.isInteger(error.code) &&
			typeof error.message === "string"
		) {
			return { kind: "error", error: new AcpError(error.message, error.code) };
		}
	}
	return { kind: "error", error: new AcpMalformedResponseError() };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
