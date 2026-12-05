import { createHash } from "node:crypto";
import type { ExtensionContext } from "@code-yeongyu/senpi";
import type { createEvalTool } from "../tool/eval-tool.ts";
import { CodemodeSessionDisposedError } from "./session-manager.ts";
import { CodemodeSessionNotStartedError } from "./session-manager-proxy.ts";

export class CodemodeRuntimeRecreationError extends Error {
	readonly name = "CodemodeRuntimeRecreationError";

	constructor(reason: string) {
		super(`codemode runtime could not be re-created: ${reason}. Start a new session or reload to bring eval back.`);
	}
}

type StartSession = (event: unknown, ctx: ExtensionContext) => Promise<void>;

/**
 * A session_start whose runtime could not be created leaves the session running with no usable manager. The
 * next eval re-creates the runtime once for that failed start (concurrent evals share the attempt) and runs; a
 * failed re-creation is reported to every later eval until the next session_start. One stderr line names the
 * failed start with a hashed session id so a recurrence stays visible. A session that ended is never recovered.
 */
type RecoveryReason = "failed_start" | "reload_shutdown";

export class StartRecovery {
	readonly #startSession: StartSession;
	readonly #report: (line: string) => void;
	#pendingRecovery: { readonly event: unknown; readonly reason: RecoveryReason } | undefined;
	#recreation: Promise<void> | undefined;
	#recreationFailure: CodemodeRuntimeRecreationError | undefined;

	constructor(
		startSession: StartSession,
		report: (line: string) => void = (line) => globalThis.process.stderr.write(`${line}\n`),
	) {
		this.#startSession = startSession;
		this.#report = report;
	}

	async runStart(event: unknown, ctx: ExtensionContext): Promise<void> {
		try {
			await this.#startSession(event, ctx);
			this.#reset();
		} catch (error) {
			this.#reset();
			this.#pendingRecovery = { event, reason: "failed_start" };
			throw error;
		}
	}

	sessionReloadShutdown(): void {
		this.#reset();
		this.#pendingRecovery = { event: { type: "session_start", reason: "reload" }, reason: "reload_shutdown" };
	}

	sessionEnded(): void {
		this.#reset();
	}

	wrapExecute<Args extends unknown[], Result>(
		execute: (...args: Args) => Promise<Result>,
		contextOf: (args: Args) => ExtensionContext,
		resolveLatest?: () => (...args: Args) => Promise<Result>,
	): (...args: Args) => Promise<Result> {
		return async (...args) => {
			const invoke = () => (resolveLatest ? resolveLatest() : execute)(...args);
			try {
				return await invoke();
			} catch (error) {
				if (!(error instanceof CodemodeSessionDisposedError || error instanceof CodemodeSessionNotStartedError)) {
					throw error;
				}
				if (this.#recreationFailure !== undefined) throw this.#recreationFailure;
				const recreation = this.#recreation ?? this.#beginRecreation(contextOf(args));
				if (recreation === undefined) throw error;
				await recreation;
				return await invoke();
			}
		};
	}

	#beginRecreation(ctx: ExtensionContext): Promise<void> | undefined {
		const pending = this.#pendingRecovery;
		if (pending === undefined) return undefined;
		const cause = pending.reason === "reload_shutdown" ? "an incomplete reload" : "a failed session_start";
		this.#report(
			`[senpi-codemode] eval re-created a runtime left disposed by ${cause} (session ${sessionHash(ctx)})`,
		);
		const recreation = this.#startSession(pending.event, ctx).then(
			() => {
				this.#recreation = undefined;
				this.#reset();
			},
			(error: unknown) => {
				this.#recreation = undefined;
				this.#recreationFailure = new CodemodeRuntimeRecreationError(
					error instanceof Error ? error.message : String(error),
				);
				throw this.#recreationFailure;
			},
		);
		this.#recreation = recreation;
		return recreation;
	}

	#reset(): void {
		this.#pendingRecovery = undefined;
		this.#recreationFailure = undefined;
	}
}

export function withStartRecovery<Tool extends ReturnType<typeof createEvalTool>>(
	recovery: StartRecovery,
	tool: Tool,
	resolveLatestExecute?: () => Tool["execute"],
): Tool {
	return { ...tool, execute: recovery.wrapExecute(tool.execute, (args) => args[4], resolveLatestExecute) };
}

export function isReloadShutdownEvent(event: unknown): boolean {
	return typeof event === "object" && event !== null && "reason" in event && event.reason === "reload";
}

function sessionHash(ctx: ExtensionContext): string {
	return createHash("sha256").update(ctx.sessionManager.getSessionId()).digest("hex").slice(0, 12);
}
