import { createInterface } from "node:readline";
import { type ChildProcess, spawn } from "node:child_process";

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
	readonly content?: { text?: string };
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
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
	/** Runs as the response frame is handled, before the promise settles. */
	readonly onResponse?: () => void;
}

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
		super(`${operation} timed out after ${timeoutMs}ms`, undefined);
		this.name = "AcpTimeoutError";
		this.operation = operation;
		this.timeoutMs = timeoutMs;
	}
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

	constructor(options: AcpClientOptions) {
		this.#options = options;
	}

	async start(): Promise<{ readonly protocolVersion: number }> {
		if (this.#child !== undefined) throw new AcpError("ACP client already started", undefined);
		const [command, ...args] = this.#options.command;
		if (command === undefined || command.length === 0) throw new AcpError("ACP command is empty", undefined);
		let child: ChildProcess;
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
		child.once("error", (error) => {
			this.#failure = `ACP child failed to start: ${errorMessage(error)}`;
			this.#failAllPending(new AcpError(this.#failure, undefined));
		});
		child.once("exit", (code, signal) => {
			// A crash mid-turn must fail pending requests instead of leaving them to time out.
			this.#failure = `ACP agent exited${code !== null ? ` with code ${code}` : ` on ${signal ?? "unknown signal"}`}`;
			this.#failAllPending(new AcpError(this.#failure, undefined));
		});
		child.stdin?.on("error", (error) => {
			// Broken-pipe failures surface asynchronously on the stdin stream, outside every
			// try/catch around the write that caused them.
			this.#failure = `ACP stdin write failed: ${errorMessage(error)}`;
			this.#failAllPending(new AcpError(this.#failure, undefined));
		});
		child.stdout?.setEncoding("utf8");
		const stdout = child.stdout;
		if (stdout === null) throw new AcpError("ACP child has no stdout pipe", undefined);
		const lines = createInterface({ input: stdout });
		lines.on("line", (line) => this.#handleLine(line));
		const result = (await this.#request(
			"initialize",
			// Boolean config values are supported; filesystem and terminal capabilities are not.
			{ protocolVersion: 1, clientCapabilities: { session: { configOptions: { boolean: {} } } } },
			this.#options.initializeTimeoutMs ?? 10_000,
		)) as { protocolVersion?: number };
		if (result.protocolVersion !== 1) {
			throw new AcpError(
				`ACP agent negotiated protocol version ${String(result.protocolVersion)}; this client implements version 1 only`,
				undefined,
			);
		}
		return { protocolVersion: 1 };
	}

	async newSession(cwd: string): Promise<{ readonly sessionId: string }> {
		const result = (await this.#request("session/new", { cwd, mcpServers: [] })) as {
			sessionId?: string;
		};
		if (typeof result.sessionId !== "string" || result.sessionId.length === 0)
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
		this.#sessionUpdateCollector = collect;
		const detach = (): void => {
			this.#sessionUpdateCollector = undefined;
		};
		try {
			const result = (await this.#request(
				"session/prompt",
				{ sessionId, prompt: [{ type: "text", text }] },
				timeoutMs ?? this.#options.promptTimeoutMs ?? 600_000,
				// The response frame ends the turn. Detaching there, not only in the finally below,
				// keeps an update the agent writes after it, even in the same stdout chunk, out of
				// the callback and the reply.
				detach,
			)) as { stopReason?: string };
			return { stopReason: result.stopReason ?? "unknown", content: chunks.join(""), usage };
		} finally {
			detach();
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

	#sessionUpdateCollector: ((update: AcpSessionUpdate) => void) | undefined;
	#failure: string | undefined;

	/**
	 * `onResponse`, when given, runs as the response frame is handled, before the returned
	 * promise settles: readline hands over later lines of the same stdout chunk first.
	 */
	async #request(method: string, params: unknown, timeoutMs = 30_000, onResponse?: () => void): Promise<unknown> {
		if (this.#child === undefined || this.#child.stdin === undefined)
			throw new AcpError("ACP client not started", undefined);
		if (this.#failure !== undefined) throw new AcpError(this.#failure, undefined);
		const id = this.#nextId++;
		return await new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new AcpTimeoutError(method, timeoutMs));
			}, timeoutMs);
			this.#pending.set(id, { resolve, reject, timer, onResponse });
			this.#send({ jsonrpc: "2.0", id, method, params });
		});
	}

	#send(message: unknown): void {
		if (this.#failure !== undefined) throw new AcpError(this.#failure, undefined);
		const stdin = this.#child?.stdin;
		if (stdin === null || stdin === undefined) throw new AcpError("ACP client not started", undefined);
		stdin.write(`${JSON.stringify(message)}\n`);
	}

	#failAllPending(error: Error): void {
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}

	#handleLine(line: string): void {
		if (line.trim().length === 0) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		// A JSON line that is not an object (null, a number, a string) is not a message.
		if (typeof parsed !== "object" || parsed === null) return;
		const message = parsed as Record<string, unknown>;
		if ("method" in message && "id" in message) {
			void this.#handleServerRequest(message);
			return;
		}
		if ("method" in message) {
			if (message.method === "session/update") {
				const params = message.params as { update?: AcpSessionUpdate } | undefined;
				const update = params?.update;
				if (update !== undefined) this.#sessionUpdateCollector?.(update);
			}
			return;
		}
		const id = message.id;
		if (typeof id !== "number") return;
		const pending = this.#pending.get(id);
		if (pending === undefined) return;
		this.#pending.delete(id);
		clearTimeout(pending.timer);
		// The response frame ends the turn here, synchronously: an update the agent writes after
		// it, even in the same stdout chunk, belongs to no turn of ours.
		pending.onResponse?.();
		const error = message.error as { code?: number; message?: string } | undefined;
		if (error !== undefined) {
			pending.reject(new AcpError(error.message ?? "ACP server error", error.code));
		} else {
			pending.resolve(message.result);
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

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
