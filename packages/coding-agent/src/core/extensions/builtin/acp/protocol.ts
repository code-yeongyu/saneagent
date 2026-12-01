import { createInterface } from "node:readline";
import { type ChildProcess, spawn } from "node:child_process";

/** A permission option offered by the agent for a `session/request_permission` request. */
export interface AcpPermissionOption {
	readonly optionId: string;
	readonly name?: string;
	readonly kind?: string;
}

/** What the client answers a `session/request_permission` request with. */
export type AcpPermissionDecision =
	| { readonly outcome: "selected"; readonly optionId: string }
	| { readonly outcome: "rejected" };

/** Token usage reported by a `usage_update` session update. */
export interface AcpUsage {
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

/** Chooses the first option whose kind starts with "allow"; rejects when none qualifies. */
export const allowFirstPolicy: AcpPermissionPolicy = async (_sessionId, options) => {
	const allowed = options.find((option) => (option.kind ?? "").startsWith("allow"));
	return allowed === undefined ? { outcome: "rejected" } : { outcome: "selected", optionId: allowed.optionId };
};

/** Rejects every permission request; use for read-only agents or untrusted servers. */
export const rejectPolicy: AcpPermissionPolicy = async () => ({ outcome: "rejected" });

/** Upper bound on agent message text collected during one `session/prompt` turn. */
export const MAX_AGENT_MESSAGE_CHARS = 1_000_000;
const TRUNCATION_MARKER = "\n[ACP agent message truncated at 1,000,000 characters]";

interface AcpSessionUpdate {
	readonly sessionUpdate?: string;
	readonly content?: { text?: string };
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
}

export class AcpError extends Error {
	readonly code: number | undefined;
	constructor(message: string, code: number | undefined) {
		super(message);
		this.name = "AcpError";
		this.code = code;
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
		this.#child = spawn(command, args, {
			cwd: this.#options.cwd,
			env: this.#options.env,
			stdio: ["pipe", "pipe", "ignore"],
		});
		this.#child.once("error", (error) => {
			this.#failure = `ACP child failed to start: ${errorMessage(error)}`;
			this.#failAllPending(new AcpError(this.#failure, undefined));
		});
		this.#child.stdout?.setEncoding("utf8");
		const stdout = this.#child.stdout;
		if (stdout === null) throw new AcpError("ACP child has no stdout pipe", undefined);
		const lines = createInterface({ input: stdout });
		lines.on("line", (line) => this.#handleLine(line));
		const result = (await this.#request(
			"initialize",
			{ protocolVersion: 1, clientCapabilities: { fs: { read: false, write: false } } },
			this.#options.initializeTimeoutMs ?? 10_000,
		)) as { protocolVersion?: number };
		return { protocolVersion: result.protocolVersion ?? 1 };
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

	async prompt(sessionId: string, text: string, timeoutMs?: number): Promise<AcpPromptOutcome> {
		const chunks: string[] = [];
		const usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } = {};
		let collected = 0;
		let truncated = false;
		const collect = (update: AcpSessionUpdate): void => {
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
				const meta = update._meta;
				if (meta?.promptTokens !== undefined) usage.promptTokens = meta.promptTokens;
				if (meta?.completionTokens !== undefined) usage.completionTokens = meta.completionTokens;
				if (meta?.totalTokens !== undefined) usage.totalTokens = meta.totalTokens;
			}
		};
		this.#sessionUpdateCollector = collect;
		try {
			const result = (await this.#request(
				"session/prompt",
				{ sessionId, prompt: [{ type: "text", text }] },
				timeoutMs ?? this.#options.promptTimeoutMs ?? 600_000,
			)) as { stopReason?: string };
			return { stopReason: result.stopReason ?? "unknown", content: chunks.join(""), usage };
		} finally {
			this.#sessionUpdateCollector = undefined;
		}
	}

	cancel(sessionId: string, reason: string): void {
		this.#send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId, reason } });
	}

	/**
	 * Ask the agent to settle, then reap the child. Sends `session/close` for the
	 * given session, waits briefly for the process to exit, and always kills the
	 * process so no half-alive agent outlives the client.
	 */
	async stop(sessionId?: string): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#failAllPending(new AcpError("ACP client stopped", undefined));
		const child = this.#child;
		if (child === undefined || child.pid === undefined) return;
		if (child.exitCode !== null || child.signalCode !== null) return;
		if (sessionId !== undefined && child.stdin !== undefined) {
			try {
				this.#send({ jsonrpc: "2.0", method: "session/close", params: { sessionId } });
			} catch {
				// The child died mid-write; the exit race below still resolves stop().
			}
		}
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
		clearTimeout(termTimer);
		clearTimeout(killTimer);
	}

	#sessionUpdateCollector: ((update: AcpSessionUpdate) => void) | undefined;
	#failure: string | undefined;

	async #request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
		if (this.#child === undefined || this.#child.stdin === undefined)
			throw new AcpError("ACP client not started", undefined);
		if (this.#failure !== undefined) throw new AcpError(this.#failure, undefined);
		const id = this.#nextId++;
		return await new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new AcpError(`${method} timed out after ${String(timeoutMs)}ms`, undefined));
			}, timeoutMs ?? 30_000);
			this.#pending.set(id, { resolve, reject, timer });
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
		let message: Record<string, unknown>;
		try {
			message = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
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
		const error = message.error as { code?: number; message?: string } | undefined;
		if (error !== undefined) {
			pending.reject(new AcpError(error.message ?? "ACP server error", error.code));
		} else {
			pending.resolve(message.result);
		}
	}

	async #handleServerRequest(message: Record<string, unknown>): Promise<void> {
		if (message.method === "session/request_permission") {
			const params = message.params as { sessionId?: string; options?: AcpPermissionOption[] } | undefined;
			const decision = await (this.#options.permissionPolicy ?? rejectPolicy)(
				params?.sessionId ?? "",
				params?.options ?? [],
			);
			this.#send({ jsonrpc: "2.0", id: message.id, result: { outcome: decision } });
			return;
		}
		this.#send({
			jsonrpc: "2.0",
			id: message.id,
			error: { code: -32601, message: "ACP client does not handle this request" },
		});
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
