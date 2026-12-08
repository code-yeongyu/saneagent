// allow: SIZE_OK — one persistent Python lifecycle state machine owns queue, generation, and retirement.
import type { KernelInterruptHandle, PendingCell } from "../../tool/types.ts";
import type {
	KernelToolsDescribeResult,
	KernelToolsInvokeOptions,
	KernelToolsInvokeRequest,
} from "../js/kernel-tools-types.ts";
import { inputAtStart } from "../shared/cell-source-at-start.ts";
import { invocationSession, registerInvocationSession } from "../shared/invocation-authority.ts";
import { KernelMemoryHost } from "../shared/kernel-memory-host.ts";
import { KernelPreludeTracker } from "../shared/kernel-prelude-plan.ts";
import { pythonDeathReason } from "./death-reason.ts";
import { runHostCell } from "./host-cell.ts";
import type { PendingRun, PythonKernelRunOptions, PythonKernelStartOptions, ResultMessage } from "./kernel-contract.ts";
import { PythonKernelTools } from "./kernel-tools-host.ts";
import { pythonStartupCeilingMs, pythonStartupHangGuardMs } from "./startup.ts";
import { failedPythonResult, PythonKernelTransport } from "./transport.ts";
import { PythonPermissionHost } from "./permission-host.ts";

export type { PythonKernelRunOptions, PythonKernelStartOptions } from "./kernel-contract.ts";
export type { KernelChild, KernelSpawnOptions, KernelSpawnProcess } from "./process.ts";

const interruptEscalationMs = 5_000;

// Every interpreter this process starts gets its own generation, so a kernel tool descriptor taken from one
// never resolves in another, whether it was replaced by reset, by a lazy restart after a crash, or by a new
// kernel instance an owner created.
let lastInterpreterGeneration = 0;
function nextInterpreterGeneration(): number {
	lastInterpreterGeneration += 1;
	return lastInterpreterGeneration;
}

export class PythonKernel {
	readonly #options: PythonKernelStartOptions;
	#transport: PythonKernelTransport | null = null;
	#pending = new Map<string, PendingRun>();
	#queue: PendingRun[] = [];
	#active: PendingRun | null = null;
	#starting: Promise<void> | null = null;
	#retirement: Promise<void> | null = null;
	#retireOffer: Promise<boolean> | null = null;
	#closePromise: Promise<void> | null = null;
	#failure: Error | null = null;
	readonly #preludes = new KernelPreludeTracker();
	readonly #memory: KernelMemoryHost | null;
	/** The newest reading the interpreter reported, named by a restart notice if it dies. */
	#lastMemory: ResultMessage["memory"];
	#generation = 0;
	#closed = false;
	readonly #tools: PythonKernelTools;
	#dead = false;
	readonly #releaseSession: () => void;
	readonly #permission: PythonPermissionHost;

	private constructor(options: PythonKernelStartOptions) {
		this.#options = options;
		this.#releaseSession = registerInvocationSession(options.sessionId, () => ({
			cwd: options.cwd,
			state: options.permissions?.state() ?? { epoch: 0, active: false, rules: [] },
		}));
		this.#memory = options.memory === undefined ? null : new KernelMemoryHost("py", options.memory);
		this.#permission = new PythonPermissionHost(options, async () => {
			this.#tools.retire("kernel_tool_stale", "Python permission authority revoked");
			this.#settleAllPending("Python permission authority revoked");
			if (this.#transport) await this.#beginRetirement(this.#transport);
		});
		this.#tools = new PythonKernelTools({
			post: (message) => this.#transport?.post(message),
			isOpen: () => this.#transport !== null && !this.#closed,
			invocation: (request, invokeOptions) => this.#permission.invocation(request, invokeOptions),
			...(options.peerKernelToolsDescribe === undefined ? {} : { peerDescribe: options.peerKernelToolsDescribe }),
		});
	}

	static async start(options: PythonKernelStartOptions): Promise<PythonKernel> {
		const kernel = new PythonKernel(options);
		try {
			await kernel.#spawn(kernel.#generation);
			return kernel;
		} catch (error) {
			kernel.#releaseSession();
			kernel.#permission.dispose();
			throw error;
		}
	}

	listKernelToolNames(): readonly string[] {
		return this.#tools.listNames();
	}

	get kernelToolEvents(): EventTarget {
		return this.#tools.events;
	}

	isAlive(): boolean {
		return !this.#dead;
	}

	drainPending(): readonly PendingCell[] {
		return [...this.#queue].map((pending) => {
			this.#pending.delete(pending.input.cellId);
			this.#removePending(pending);
			return { input: pending.input, settle: pending.resolve };
		});
	}

	describeKernelTools(names: readonly string[]): Promise<KernelToolsDescribeResult> {
		return this.#tools.describe(names);
	}

	async invokeKernelTool(
		request: KernelToolsInvokeRequest,
		options?: AbortSignal | KernelToolsInvokeOptions,
	): Promise<unknown> {
		await this.#permission.admit();
		invocationSession(
			this.#options.sessionId,
			{
				cwd: this.#options.cwd,
				state: this.#options.permissions?.state() ?? { epoch: 0, active: false, rules: [] },
			},
			options,
			this.#options.permissions?.resolveSession,
		);
		return await this.#tools.invoke(request, options);
	}

	run(input: PythonKernelRunOptions): Promise<ResultMessage> {
		if (this.#failure) return Promise.reject(this.#failure);
		if (this.#closed) return Promise.reject(new Error("Python kernel is closed"));
		if (this.#dead) return Promise.reject(new Error("Python kernel died"));
		return new Promise<ResultMessage>((resolve, reject) => {
			const pending: PendingRun = { input, resolve, reject, startedAt: null, timeoutTimer: null };
			this.#pending.set(input.cellId, pending);
			this.#queue.push(pending);
			this.#startNext();
		});
	}

	cancelQueued(cellId: string, reason: string): boolean {
		const pending = this.#queue.find((run) => run.input.cellId === cellId);
		if (!pending) return false;
		this.#settleRun(pending, failedPythonResult(cellId, reason));
		return true;
	}

	queueSnapshot(): { activeCellId: string | null; queuedCellIds: readonly string[] } {
		return {
			activeCellId: this.#active?.input.cellId ?? null,
			queuedCellIds: this.#queue.map((run) => run.input.cellId),
		};
	}

	async interrupt(reason = "interrupted", cellId?: string): Promise<KernelInterruptHandle> {
		if (this.#failure) throw this.#failure;
		if (cellId !== undefined && this.#active?.input.cellId !== cellId) {
			const cancelled = this.cancelQueued(cellId, reason);
			return { stateRetained: Promise.resolve(true), ...(cancelled ? {} : { note: "cell not found" }) };
		}
		if (cellId === undefined) {
			for (const pending of [...this.#queue]) {
				pending.interruptReason = reason;
				this.#settleRun(pending, failedPythonResult(pending.input.cellId, "Eval interrupted"));
			}
		}
		const active = this.#active;
		if (active?.hostAbort && active.interruptReason === undefined) {
			active.interruptReason = reason;
			void this.#stopHostEntry(active, failedPythonResult(active.input.cellId, "Eval interrupted"));
			return { stateRetained: Promise.resolve(true) };
		}
		const transport = this.#transport;
		if (!active || !transport || active.interruptReason !== undefined)
			return { stateRetained: Promise.resolve(true) };
		active.interruptReason = reason;
		if (active.timeoutTimer) clearTimeout(active.timeoutTimer);
		active.timeoutTimer = null;
		active.escalationTimer = setTimeout(
			() => void this.#escalateInterruptedRun(active).catch(() => undefined),
			interruptEscalationMs,
		);
		const stateRetained = new Promise<boolean>((resolve) => {
			active.resolveStateRetained = resolve;
		});
		transport.interrupt(reason);
		return { stateRetained };
	}

	async reset(): Promise<void> {
		if (this.#failure) throw this.#failure;
		if (this.#closed) throw new Error("Python kernel is closed");
		this.#permission.revoke();
		const generation = ++this.#generation;
		this.#tools.retire("kernel_tool_stale", "Python kernel was reset; its kernel tools are gone");
		const prior = this.#starting;
		const operation = (async () => {
			await prior?.catch(() => undefined);
			if (this.#failure) throw this.#failure;
			if (this.#closed || generation !== this.#generation) throw new Error("Python kernel reset was superseded");
			const transport = this.#transport;
			if (transport) await this.#beginRetirement(transport);
			if (this.#closed || generation !== this.#generation) throw new Error("Python kernel reset was superseded");
			await this.#spawn(generation);
		})();
		this.#starting = operation;
		this.#settleAllPending("Python kernel reset");
		try {
			await operation;
		} finally {
			this.#finishStarting(operation);
		}
	}

	deliverToolReply(): void {}

	async retireIfIdle(): Promise<boolean> {
		if (
			this.#closed ||
			this.#dead ||
			this.#failure !== null ||
			this.#active !== null ||
			this.#queue.length > 0 ||
			this.#starting !== null ||
			this.#retirement !== null ||
			this.#retireOffer !== null ||
			this.#tools.listNames().length > 0 ||
			this.#transport === null
		) {
			return false;
		}
		const transport = this.#transport;
		const offer = transport.offerRetire();
		this.#retireOffer = offer;
		try {
			const retired = await offer;
			if (!retired) return false;
			if (!this.#closed) await this.close();
			return true;
		} finally {
			if (this.#retireOffer === offer) this.#retireOffer = null;
			if (!this.#closed) this.#startNext();
		}
	}

	async close(): Promise<void> {
		if (this.#closePromise) return await this.#closePromise;
		this.#permission.revoke();
		this.#closed = true;
		this.#releaseSession();
		this.#generation += 1;
		this.#tools.retire("tools_unavailable", "Python kernel is closed");
		this.#settleAllPending("Python kernel closed");
		const starting = this.#starting;
		const retireOffer = this.#retireOffer;
		this.#closePromise = (async () => {
			await starting?.catch(() => undefined);
			await this.#retirement?.catch(() => undefined);
			const transport = this.#transport;
			if (!transport) {
				await retireOffer?.catch(() => undefined);
				this.#permission.dispose();
				return;
			}
			try {
				await transport.close();
			} catch (error) {
				if (error instanceof Error) throw this.#recordFailure(error);
				throw error;
			}
			await retireOffer?.catch(() => undefined);
			if (this.#transport === transport) this.#transport = null;
			this.#permission.dispose();
		})();
		return await this.#closePromise;
	}

	#startNext(): void {
		if (
			this.#closed ||
			this.#dead ||
			this.#failure ||
			this.#active ||
			this.#starting ||
			this.#retirement ||
			this.#retireOffer ||
			this.#queue.length === 0
		)
			return;
		const starting = this.#activateNext();
		this.#starting = starting;
		void starting.then(
			() => this.#finishStarting(starting),
			(error: unknown) => {
				this.#rejectAllPending(error);
				this.#finishStarting(starting);
			},
		);
	}

	async #activateNext(): Promise<void> {
		await this.#permission.admit();
		await this.#ensureStarted();
		if (this.#closed || this.#active || this.#retirement) return;
		const pending = this.#queue.shift();
		if (!pending || !this.#pending.has(pending.input.cellId)) return;
		this.#active = pending;
		pending.startedAt = performance.now();
		pending.input.onStarted?.();
		const timeoutMs = pending.input.timeoutMs;
		if (timeoutMs !== undefined)
			pending.timeoutTimer = setTimeout(() => this.#timeoutRun(pending, timeoutMs), timeoutMs);
		const host = pending.input.host;
		if (host !== undefined) {
			runHostCell(pending, host, {
				emit: (message) => (pending.input.onMessage ?? this.#options.onMessage)?.(message),
				settle: (result) => this.#settleRun(pending, result),
			});
			return;
		}
		const input = inputAtStart(pending.input);
		if ("refused" in input) {
			this.#settleRun(pending, failedPythonResult(pending.input.cellId, input.refused));
			return;
		}
		try {
			this.#transport?.run({
				...input,
				preludePlan: this.#preludes.plan(input.kernelPreludes ?? []),
			});
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			this.#rejectRun(pending, failure);
		}
	}

	#finishStarting(starting: Promise<void>): void {
		if (this.#starting === starting) this.#starting = null;
		this.#startNext();
	}

	#timeoutRun(pending: PendingRun, timeoutMs: number): void {
		if (this.#active !== pending) return;
		const timedOut = failedPythonResult(pending.input.cellId, `Python kernel timed out after ${timeoutMs}ms`);
		if (pending.hostAbort) {
			void this.#stopHostEntry(pending, timedOut);
			return;
		}
		if (this.#transport) void this.#beginRetirement(this.#transport).catch(() => undefined);
		this.#settleRun(pending, timedOut);
	}

	/**
	 * Aborts a running host entry and settles it only once its executor has stopped (or after the same bound the
	 * interpreter gets before escalation), so the next queue entry never overlaps the aborted host work. An
	 * executor that finished successfully despite the abort reports that outcome: its work did commit.
	 */
	async #stopHostEntry(pending: PendingRun, stopped: ResultMessage): Promise<void> {
		pending.hostAbort?.abort();
		const done = pending.hostDone;
		let bound: ReturnType<typeof setTimeout> | undefined;
		const outcome =
			done === undefined
				? undefined
				: await Promise.race([
						done,
						new Promise<undefined>((resolve) => {
							bound = setTimeout(() => resolve(undefined), interruptEscalationMs);
						}),
					]);
		if (bound !== undefined) clearTimeout(bound);
		if (outcome?.ok === true) {
			pending.interruptReason = undefined;
			this.#settleRun(pending, outcome);
			return;
		}
		this.#settleRun(pending, stopped);
	}

	async #ensureStarted(): Promise<void> {
		await this.#retirement;
		if (this.#failure) throw this.#failure;
		if (this.#transport) return;
		await this.#spawn(this.#generation);
	}

	async #spawn(generation: number): Promise<void> {
		if (this.#closed || generation !== this.#generation) throw new Error("Python kernel startup was superseded");
		this.#memory?.processReplaced();
		this.#lastMemory = undefined;
		this.#transport = await PythonKernelTransport.start({
			...this.#options,
			permission: this.#permission,
			onMessage: (message) => {
				if (message.type === "result") return;
				if (generation === this.#generation && this.#tools.consume(message)) return;
				const callback =
					message.type === "ready" || message.type === "init-failed" || message.type === "closed"
						? this.#options.onMessage
						: (this.#active?.input.onMessage ?? this.#options.onMessage);
				callback?.(message);
			},
			startupTimeoutMs: this.#options.startupTimeoutMs ?? pythonStartupHangGuardMs,
			startupCeilingMs: this.#options.startupCeilingMs ?? pythonStartupCeilingMs,
			kernelGeneration: nextInterpreterGeneration(),
			isOwned: () => !this.#closed && generation === this.#generation,
			onRetirementFailure: (transport, error) => {
				if (!this.#transport) this.#transport = transport;
				this.#recoverWhenGone(transport, this.#recordFailure(error));
			},
			onLateRetire: (transport, cleanup) => {
				if (this.#transport !== transport || this.#closed) return;
				this.#transport = null;
				this.#lastMemory = undefined;
				this.#memory?.processReplaced();
				this.#tools.retire("tools_unavailable", "Python kernel retired while idle");
				const active = this.#active;
				if (active !== null) {
					if (active.timeoutTimer) clearTimeout(active.timeoutTimer);
					if (active.escalationTimer) clearTimeout(active.escalationTimer);
					active.timeoutTimer = null;
					active.escalationTimer = undefined;
					active.startedAt = null;
					this.#active = null;
					this.#queue.unshift(active);
				}
				if (cleanup !== null) {
					const retirement = cleanup.finally(() => {
						if (this.#retirement === retirement) this.#retirement = null;
						this.#startNext();
					});
					this.#retirement = retirement;
					return;
				}
				this.#startNext();
			},
			onResult: (transport, result) => this.#onResult(transport, result),
			onError: (transport, error) => this.#onError(transport, error),
			onExit: (transport, error, exit) =>
				this.#onExit(transport, error, pythonDeathReason(error.message, exit, this.#lastMemory)),
		});
	}

	#onResult(transport: PythonKernelTransport, result: ResultMessage): void {
		if (this.#transport !== transport) return;
		if (result.memory !== undefined) this.#lastMemory = result.memory;
		const pending = this.#pending.get(result.cellId);
		if (pending) {
			const annotated = this.#memory?.annotate(result) ?? result;
			(pending.input.onMessage ?? this.#options.onMessage)?.(annotated);
			this.#settleRun(pending, annotated);
		}
		// A result frame from the live runner proves the process survived the interrupt.
		if (pending?.resolveStateRetained) pending.resolveStateRetained(true);
		this.#recycleOverCeilingWhenIdle();
	}

	/** An over-ceiling kernel restarts only once no cell is running or queued on it. */
	#recycleOverCeilingWhenIdle(): void {
		if (!this.#memory?.claimRecycle(this.#active === null && this.#queue.length === 0)) return;
		// A failed restart is recorded in #failure and rejects the next run; a superseded one lost to close/reset.
		void this.reset().catch(() => undefined);
	}

	#onExit(transport: PythonKernelTransport, error: Error, reason: string): void {
		if (this.#transport !== transport) return;
		this.#transport = null;
		this.#tools.retire("kernel_tool_stale", "Python kernel died; its kernel tools are gone");
		// With an owner listening, a death is final for this instance: the cells that never started stay
		// queued for `drainPending` and the owner replaces it. Without one it respawns lazily, as before.
		const onDeath = this.#options.onDeath;
		if (onDeath) this.#dead = true;
		const active = this.#active;
		if (active) {
			if (active.resolveStateRetained) active.resolveStateRetained(false);
			const message = onDeath ? "Python kernel died; every global is lost" : "Python kernel died";
			this.#settleRun(active, failedPythonResult(active.input.cellId, message, error.message));
		}
		if (onDeath) onDeath(reason);
		else this.#startNext();
	}

	/**
	 * A retirement that timed out is reported, and no second interpreter starts while the first may live.
	 * Once that process is seen to exit after all, the failure is over: this instance is dead, not broken.
	 */
	#recoverWhenGone(transport: PythonKernelTransport, failure: Error): void {
		const onDeath = this.#options.onDeath;
		if (!onDeath) return;
		void transport.whenGone().then(() => {
			if (this.#closed || this.#failure !== failure) return;
			this.#failure = null;
			this.#dead = true;
			if (this.#transport === transport) this.#transport = null;
			onDeath("an interpreter that outlived its SIGKILL grace");
		});
	}

	#onError(transport: PythonKernelTransport, error: Error): void {
		if (this.#transport !== transport) return;
		const retirement = this.#beginRetirement(transport);
		void retirement.then(
			() => undefined,
			(retirementError: unknown) => {
				this.#recordFailure(
					retirementError instanceof Error ? retirementError : new Error(String(retirementError)),
				);
			},
		);
		// With an owner, the retired interpreter is a death like an exit (senpi#3612): replaced, and announced.
		const onDeath = this.#options.onDeath;
		if (onDeath) this.#dead = true;
		const active = this.#active;
		if (active) {
			if (active.resolveStateRetained) active.resolveStateRetained(false);
			const message = onDeath ? "Python kernel died; every global is lost" : "Python kernel died";
			this.#settleRun(active, failedPythonResult(active.input.cellId, message, error.message));
		}
		onDeath?.(`a failure of its control pipe (${error.message})`);
	}

	#settleRun(pending: PendingRun, result: ResultMessage): void {
		if (!this.#pending.delete(pending.input.cellId)) return;
		this.#removePending(pending);
		const durationMs = pending.startedAt === null ? 0 : Math.max(0, performance.now() - pending.startedAt);
		if (pending.interruptReason !== undefined) {
			const message =
				pending.interruptReason === "Eval interrupted"
					? "Eval interrupted"
					: `Eval interrupted: ${pending.interruptReason}`;
			const error = result.ok ? { message } : { ...result.error, message };
			pending.resolve({ type: "result", cellId: pending.input.cellId, ok: false, error, durationMs });
		} else {
			pending.resolve(result.durationMs === 0 ? { ...result, durationMs } : result);
		}
		this.#startNext();
	}

	#rejectRun(pending: PendingRun, error: unknown): void {
		if (!this.#pending.delete(pending.input.cellId)) return;
		this.#removePending(pending);
		pending.reject(error);
		this.#startNext();
	}

	#removePending(pending: PendingRun): void {
		this.#permission.settle(pending.input.cellId);
		pending.hostAbort?.abort();
		if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
		if (pending.escalationTimer) clearTimeout(pending.escalationTimer);
		pending.timeoutTimer = null;
		pending.escalationTimer = undefined;
		if (this.#active === pending) this.#active = null;
		const queuedIndex = this.#queue.indexOf(pending);
		if (queuedIndex >= 0) this.#queue.splice(queuedIndex, 1);
	}

	#settleAllPending(message: string): void {
		for (const pending of [...this.#pending.values()])
			this.#settleRun(pending, failedPythonResult(pending.input.cellId, message));
	}

	#rejectAllPending(error: unknown): void {
		for (const pending of [...this.#pending.values()]) this.#rejectRun(pending, error);
	}

	async #escalateInterruptedRun(pending: PendingRun): Promise<void> {
		if (this.#active !== pending || pending.interruptReason === undefined) return;
		const transport = this.#transport;
		if (pending.resolveStateRetained) pending.resolveStateRetained(false);
		if (transport) await this.#beginRetirement(transport);
		if (this.#pending.has(pending.input.cellId))
			this.#settleRun(pending, failedPythonResult(pending.input.cellId, "Eval interrupted"));
	}

	#beginRetirement(transport: PythonKernelTransport): Promise<void> {
		if (this.#retirement) return this.#retirement;
		const operation = (async () => {
			try {
				await transport.retire();
			} catch (error) {
				if (!(error instanceof Error)) throw error;
				const failure = this.#recordFailure(error);
				this.#recoverWhenGone(transport, failure);
				throw failure;
			}
			if (this.#transport === transport) this.#transport = null;
		})();
		const retirement = operation.finally(() => {
			if (this.#retirement === retirement) this.#retirement = null;
			this.#startNext();
		});
		this.#retirement = retirement;
		return retirement;
	}

	#recordFailure(error: Error): Error {
		this.#failure = error;
		this.#rejectAllPending(error);
		return error;
	}
}
