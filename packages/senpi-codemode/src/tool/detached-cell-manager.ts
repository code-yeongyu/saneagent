import { join } from "node:path";
import type { AgentToolResult } from "@code-yeongyu/senpi";
import { DEFAULT_RETAINED_IMAGES_MB, DEFAULT_RETAINED_RESULTS_MB } from "../config/memory-settings.ts";
import {
	DEFAULT_HARD_LIMIT_SECONDS,
	DEFAULT_MAX_DETACHED_CELLS,
	DEFAULT_RUN_BUDGET_SECONDS,
} from "../config/settings.ts";
import type { WakeSourceState } from "../extension/wake-source-state.ts";
import type { CellDeadlineExpiry } from "./cell-deadlines.ts";
import type {
	EvalDetachedCellManagerOptions,
	EvalDetachedCellSnapshot,
	EvalDetachedCellStatusEntry,
} from "./detached-cell-contract.ts";
import { cancelledDetachedResult, detachedErrorResult, snapshotDetachedCell } from "./detached-cell-snapshot.ts";
import {
	activeDetachedCellReuseError,
	allowsDetachedCellTransition,
	detachedCellIsActive,
} from "./detached-cell-state.ts";
import { detachedStatusEntries, detachedWakeSourceState } from "./detached-cell-status.ts";
import { DetachedNotificationQueue } from "./detached-notification-queue.ts";
import { SettlingCells } from "./detached-settling.ts";
import { createManagedCell, type LiveResultProvider, type ManagedCell } from "./managed-cell.ts";
import { SettledImageSpill } from "./settled-image-spill.ts";
import { TerminalSnapshotStore } from "./terminal-snapshot-store.ts";
import type { EvalKernel, EvalLanguage, EvalToolDetails, EvalToolInput } from "./types.ts";

export type {
	EvalDetachedCellManagerOptions,
	EvalDetachedCellNotification,
	EvalDetachedCellNotifier,
	EvalDetachedCellSnapshot,
	EvalDetachedCellState,
	EvalDetachedCellStatusEntry,
} from "./detached-cell-contract.ts";

export class EvalCellNotFoundError extends Error {
	readonly code = "eval_cell_not_found";

	constructor(cellId: string, suggestion?: string) {
		super(
			suggestion === undefined
				? `Unknown detached eval cell "${cellId}"`
				: `Unknown detached eval cell "${cellId}"; did you mean "${suggestion}"?`,
		);
		this.name = "EvalCellNotFoundError";
	}
}

function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
			current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution));
		}
		previous = current;
	}
	return previous[b.length] ?? 0;
}

/**
 * The one known id within a quarter of the mistyped id's length (at least 1 edit), or undefined when
 * none is that close or two or more tie for closest, so a suggestion never picks between candidates.
 */
function closestCellId(cellId: string, known: Iterable<string>): string | undefined {
	const limit = Math.max(1, Math.floor(cellId.length / 4));
	let best: string | undefined;
	let bestDistance = Number.POSITIVE_INFINITY;
	let tied = false;
	for (const candidate of known) {
		const distance = editDistance(cellId, candidate);
		if (distance > limit) continue;
		if (distance < bestDistance) {
			best = candidate;
			bestDistance = distance;
			tied = false;
		} else if (distance === bestDistance) {
			tied = true;
		}
	}
	return tied ? undefined : best;
}

export class EvalDetachedCellManager {
	readonly #onStatusChange: ((entries: readonly EvalDetachedCellStatusEntry[]) => void) | undefined;
	readonly #onWakeSourceState: ((state: WakeSourceState) => void) | undefined;
	readonly #cells = new Map<string, ManagedCell>();
	readonly #interrupting = new Map<string, ManagedCell>();
	readonly #detached = new Map<string, ManagedCell>();
	/** Ended cells whose final result is still settling, by id; a new cell under the id supersedes the old one. */
	readonly #amending = new Map<string, ManagedCell>();
	readonly #settling = new SettlingCells<ManagedCell>(() => this.#emitWakeSourceState([...this.#detached.values()]));
	readonly #terminalSnapshots: TerminalSnapshotStore;
	readonly #notificationQueue: DetachedNotificationQueue;
	readonly #now: () => number;
	readonly #hardLimitSeconds: number;
	readonly #runBudgetSeconds: number;
	readonly #maxDetachedCells: number;

	constructor(options: EvalDetachedCellManagerOptions = {}) {
		this.#onStatusChange = options.onStatusChange;
		this.#onWakeSourceState = options.onWakeSourceState;
		this.#notificationQueue = new DetachedNotificationQueue(options.notifier);
		this.#now = options.now ?? Date.now;
		this.#hardLimitSeconds = options.hardLimitSeconds ?? DEFAULT_HARD_LIMIT_SECONDS;
		this.#runBudgetSeconds = options.runBudgetSeconds ?? DEFAULT_RUN_BUDGET_SECONDS;
		this.#maxDetachedCells = options.maxDetachedCells ?? DEFAULT_MAX_DETACHED_CELLS;
		const artifactsDir = options.artifactsDir;
		this.#terminalSnapshots = new TerminalSnapshotStore({
			byteBudget: options.retainedResultsBytes ?? DEFAULT_RETAINED_RESULTS_MB * 1024 * 1024,
			...(artifactsDir === undefined
				? {}
				: {
						spill: new SettledImageSpill({
							dir: join(artifactsDir, "settled-images"),
							byteBudget: options.retainedImagesBytes ?? DEFAULT_RETAINED_IMAGES_MB * 1024 * 1024,
						}),
					}),
		});
	}

	get maxDetachedCells(): number {
		return this.#maxDetachedCells;
	}

	create(cellId: string, input: EvalToolInput, onKill?: (error: Error) => void): ManagedCell {
		const existing = this.#cells.get(cellId);
		if (existing !== undefined) {
			if (detachedCellIsActive(existing.state)) throw activeDetachedCellReuseError(existing);
			this.#cells.delete(cellId);
		}
		this.#terminalSnapshots.delete(cellId);
		this.#amending.delete(cellId);
		const cell = createManagedCell({
			cellId,
			input,
			now: this.#now,
			defaultHardLimitSeconds: this.#hardLimitSeconds,
			defaultRunBudgetSeconds: this.#runBudgetSeconds,
			onKill,
			onExpire: (expiredId, expiry) => {
				const managed = this.#cells.get(expiredId);
				if (managed !== undefined) void this.#expireDeadline(managed, expiry);
			},
		});
		this.#cells.set(cellId, cell);
		return cell;
	}

	bindKernel(
		cell: ManagedCell,
		kernel: EvalKernel,
		liveResult: LiveResultProvider,
		onKill?: (error: Error) => void,
	): void {
		if (!detachedCellIsActive(cell.state)) return;
		cell.onKill = onKill ?? cell.onKill;
		cell.kernel = kernel;
		cell.liveResult = liveResult;
		cell.canDetach = true;
	}

	markRunning(cell: ManagedCell): void {
		if (!allowsDetachedCellTransition(cell.state, "running")) return;
		cell.state = "running";
		cell.runStartedAtMs = this.#now();
		cell.deadlines.resume();
		if (cell.detached) this.#emitStatus();
	}

	/** A host bridge call is in flight for this cell; its run budget stops charging until {@link resume}. */
	pause(cell: ManagedCell): void {
		cell.deadlines.pause();
	}

	resume(cell: ManagedCell): void {
		cell.deadlines.resume();
	}

	detach(cell: ManagedCell): boolean {
		if (
			!cell.canDetach ||
			!detachedCellIsActive(cell.state) ||
			cell.detached ||
			!(this.#detached.size < this.#maxDetachedCells)
		)
			return false;
		cell.detached = true;
		cell.wasDetached = true;
		this.#detached.set(cell.cellId, cell);
		this.#emitStatus();
		return true;
	}

	/**
	 * Ends the cell with `result` now. When `final` is given, the cell's result becomes what it resolves to (the result
	 * with its written files) and the completion notification waits for it; the state never does.
	 */
	complete(
		cell: ManagedCell,
		result: AgentToolResult<EvalToolDetails>,
		final?: Promise<AgentToolResult<EvalToolDetails>>,
	): boolean {
		const state =
			result.details.cells?.[0]?.status === "cancelled"
				? "cancelled"
				: result.details.isError === true
					? "failed"
					: "completed";
		if (final !== undefined && allowsDetachedCellTransition(cell.state, state)) {
			this.#amending.set(cell.cellId, cell);
			// A settlement that fails keeps the result the cell ended with.
			cell.finalResult = final.then(
				(amended) => this.#amend(cell, amended),
				() => this.#amend(cell, undefined),
			);
		}
		return this.#settle(cell, state, result);
	}

	fail(cell: ManagedCell, error: Error): boolean {
		return this.#settle(cell, "failed", detachedErrorResult(cell, error));
	}

	async stop(cellId: string, reason = "Stopped detached eval cell"): Promise<EvalDetachedCellSnapshot> {
		const live = this.#cells.get(cellId) ?? this.#interrupting.get(cellId);
		if (live === undefined) return this.#terminal(cellId);
		if (live.state === "queued") this.#cancelQueued(live, reason);
		else if (detachedCellIsActive(live.state)) await this.#cancel(live, reason);
		await live.interruptOutcome?.promise;
		return this.#snapshot(live);
	}

	/**
	 * A client's background stop: every detached cell is stopped at once, each through {@link stop}, and its completion
	 * notice waits for the next turn instead of starting one. Settles with each cell's outcome, in start order.
	 */
	async stopAllDetached(
		reason: string,
	): Promise<readonly { readonly cellId: string; readonly summary?: string; readonly error?: unknown }[]> {
		const cells = [...this.#detached.values()].sort((a, b) => a.startedAtMs - b.startedAtMs);
		for (const cell of cells) cell.noticeNextTurn = true;
		const results = await Promise.allSettled(cells.map(async (cell) => await this.stop(cell.cellId, reason)));
		return cells.map((cell, index) => {
			const result = results[index];
			return {
				cellId: cell.cellId,
				...(cell.input.summary ? { summary: cell.input.summary } : {}),
				...(result?.status === "rejected" ? { error: result.reason } : {}),
			};
		});
	}

	peek(cellId: string): EvalDetachedCellSnapshot {
		const live = this.#cells.get(cellId);
		return live === undefined ? this.#terminal(cellId) : this.#snapshot(live);
	}

	liveCells(language?: EvalLanguage, opts?: { except?: string }): readonly EvalDetachedCellSnapshot[] {
		return [...this.#cells.values()]
			.filter(
				(cell) =>
					detachedCellIsActive(cell.state) &&
					(language === undefined || cell.input.language === language) &&
					cell.cellId !== opts?.except,
			)
			.sort((a, b) => a.startedAtMs - b.startedAtMs)
			.map((cell) => this.#snapshot(cell));
	}

	list(): { live: readonly EvalDetachedCellSnapshot[]; recent: readonly EvalDetachedCellSnapshot[] } {
		return { live: this.liveCells(), recent: this.#terminalSnapshots.list() };
	}

	/** The cell's final snapshot: once it ended and its result has its written files. */
	async waitForTerminal(cellId: string): Promise<EvalDetachedCellSnapshot> {
		const cell = this.#cells.get(cellId) ?? this.#amending.get(cellId);
		if (cell === undefined) return this.#terminal(cellId);
		await cell.terminal.promise;
		await cell.finalResult;
		return this.#snapshot(cell);
	}

	/**
	 * Stop every detached cell, queued ones included, and return what was stopped. With `silent`, a stopped cell queues
	 * no completion notice: a session stop (oh-my-openagent#14390) must not wake the session it just stopped.
	 */
	async stopDetached(
		reason: string,
		{ silent = false }: { readonly silent?: boolean } = {},
	): Promise<readonly { readonly cellId: string; readonly summary: string | undefined }[]> {
		const detached = [...this.#detached.values()];
		if (silent) for (const cell of detached) cell.notificationQueued = true;
		// Dequeue first: interrupting an active run can synchronously start its next waiter.
		for (const cell of detached) if (cell.state === "queued") this.#cancelQueued(cell, reason);
		await Promise.allSettled(detached.map(async (cell) => await this.stop(cell.cellId, reason)));
		if (detached.length === 0) this.#emitWakeSourceState([]);
		return detached.map((cell) => ({ cellId: cell.cellId, summary: cell.input.summary }));
	}

	async dispose(): Promise<void> {
		await this.stopDetached("Session ended; detached eval cell cancelled");
		await this.#notificationQueue.flush();
		this.#cells.clear();
		this.#terminalSnapshots.clear();
	}

	async flushNotifications(): Promise<void> {
		await this.#notificationQueue.flush();
	}

	/** Re-publish the current snapshot; consumers reset their per-source counts at session_start. */
	publishWakeSourceState(): void {
		this.#emitWakeSourceState([...this.#detached.values()]);
	}

	#settle(
		cell: ManagedCell,
		state: "completed" | "failed" | "cancelled",
		result: AgentToolResult<EvalToolDetails>,
	): boolean {
		if (!allowsDetachedCellTransition(cell.state, state)) return false;
		cell.deadlines.clear();
		cell.state = state;
		cell.terminalResult = result;
		cell.liveResult = undefined;
		cell.terminal.resolve(this.#snapshot(cell));
		this.#cells.delete(cell.cellId);
		this.#refreshTerminalSnapshot(cell);
		if (cell.wasDetached) {
			this.#detached.delete(cell.cellId);
			const settling =
				cell.finalResult === undefined || cell.notificationQueued
					? undefined
					: { ready: cell.finalResult, onDelivered: this.#settling.hold(cell) };
			this.#emitStatus();
			if (!cell.notificationQueued) {
				cell.notificationQueued = true;
				this.#notificationQueue.enqueue({
					snapshot: async () => {
						await cell.interruptOutcome?.promise;
						return this.#snapshot(cell);
					},
					nextTurn: () => cell.noticeNextTurn,
					...settling,
				});
			}
		}
		return true;
	}

	/**
	 * A kill deadline fired (see {@link CellDeadlines}). A foreground cell is killed through the
	 * CellExecution that still awaits it; a detached cell is cancelled here, which interrupts its kernel.
	 */
	async #expireDeadline(cell: ManagedCell, expiry: CellDeadlineExpiry): Promise<void> {
		if (!detachedCellIsActive(cell.state)) return;
		const foreground = !cell.detached && cell.onKill !== undefined;
		cell.hardLimited = expiry.kind === "hard-limit";
		cell.runBudgetExhausted = expiry.kind === "run-budget";
		if (cell.state === "queued") {
			this.#cancelQueued(cell, expiry.error.message, expiry.error);
			return;
		}
		if (foreground) {
			if (this.#settle(cell, "cancelled", cancelledDetachedResult(cell))) cell.onKill?.(expiry.error);
			return;
		}
		await this.#cancel(cell, expiry.error.message);
	}

	#cancelQueued(cell: ManagedCell, reason: string, error = new Error(reason)): void {
		const dequeued = cell.kernel?.cancelQueued(cell.cellId, reason) ?? false;
		cell.stateRetained = true;
		this.#settle(cell, "cancelled", cancelledDetachedResult(cell));
		// Acquisition/reset has no queue promise yet; its execution has no interrupt target either.
		if (!dequeued) cell.onKill?.(error);
	}

	async #cancel(cell: ManagedCell, reason: string): Promise<void> {
		const outcome = Promise.withResolvers<void>();
		cell.interruptOutcome = outcome;
		this.#interrupting.set(cell.cellId, cell);
		try {
			if (!this.#settle(cell, "cancelled", cancelledDetachedResult(cell)) || cell.kernel === undefined) return;
			const handle = await cell.kernel.interrupt(reason, cell.cellId);
			cell.interruptNote = handle.note;
			cell.stateRetained = await handle.stateRetained;
		} finally {
			outcome.resolve();
			if (this.#interrupting.get(cell.cellId) === cell) this.#interrupting.delete(cell.cellId);
			this.#refreshTerminalSnapshot(cell);
		}
	}

	#amend(cell: ManagedCell, result: AgentToolResult<EvalToolDetails> | undefined): void {
		if (this.#amending.get(cell.cellId) !== cell) return;
		this.#amending.delete(cell.cellId);
		if (result === undefined) return;
		cell.terminalResult = result;
		this.#refreshTerminalSnapshot(cell);
	}

	#refreshTerminalSnapshot(cell: ManagedCell): void {
		if (!this.#cells.has(cell.cellId)) this.#terminalSnapshots.remember(this.#snapshot(cell));
	}

	#emitStatus(): void {
		const liveCells = [...this.#detached.values()];
		this.#onStatusChange?.(detachedStatusEntries(liveCells));
		this.#emitWakeSourceState(liveCells);
	}

	#emitWakeSourceState(liveCells: readonly ManagedCell[]): void {
		this.#onWakeSourceState?.(detachedWakeSourceState([...liveCells, ...this.#settling.values()]));
	}

	#snapshot(cell: ManagedCell): EvalDetachedCellSnapshot {
		return snapshotDetachedCell(cell, this.#now());
	}

	#terminal(cellId: string): EvalDetachedCellSnapshot {
		const snapshot = this.#terminalSnapshots.get(cellId);
		if (snapshot === undefined) {
			const known = new Set([
				...this.#cells.keys(),
				...this.#interrupting.keys(),
				...this.#terminalSnapshots.list().map((entry) => entry.cellId),
			]);
			throw new EvalCellNotFoundError(cellId, closestCellId(cellId, known));
		}
		return snapshot;
	}
}
