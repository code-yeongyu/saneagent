import type { AgentToolResult } from "@code-yeongyu/senpi";
import type { WakeSourceState } from "../extension/wake-source-state.ts";
import type { EvalImageContent } from "./image-resize.ts";
import type { QueuedWait } from "./queued-wait.ts";
import type { EvalLanguage, EvalToolDetails } from "./types.ts";

export type EvalDetachedCellState = "queued" | "running" | "detached" | "completed" | "failed" | "cancelled";

export interface EvalDetachedCellSnapshot {
	readonly cellId: string;
	readonly language: EvalLanguage;
	readonly startedAtMs: number;
	readonly state: EvalDetachedCellState;
	readonly queuedBehind?: readonly string[];
	/** Set when the cell is queued with nothing ahead of it and waits on something other than its kernel. */
	readonly waitingFor?: QueuedWait;
	readonly outputTail: string;
	readonly result: AgentToolResult<EvalToolDetails>;
	readonly stateRetained: boolean | undefined;
	/** Kernel-supplied detail about the interrupt outcome, e.g. an abandoned blocked worker. */
	readonly interruptNote?: string;
	/** Set only when the wall-clock kill deadline ended this cell. */
	readonly hardLimitSeconds?: number;
	/** Set only when the cell's own execution time exhausted its run budget. */
	readonly runBudgetSeconds?: number;
}

export interface EvalDetachedCellNotification {
	readonly cellId: string;
	readonly content: string;
	/** Images the cell displayed, delivered with the notification the way a foreground result delivers them. */
	readonly images?: readonly EvalImageContent[];
	/** The cell was stopped by a client's background stop: its notice waits for the next turn instead of starting one. */
	readonly nextTurn?: true;
}

export interface EvalDetachedCellNotifier {
	notify(cells: readonly EvalDetachedCellNotification[]): void;
}

export interface EvalDetachedCellStatusEntry {
	readonly cellId: string;
	readonly language: EvalLanguage;
	readonly summary?: string;
	readonly startedAtMs: number;
	readonly queuedBehind?: readonly string[];
}

export interface EvalDetachedCellManagerOptions {
	readonly artifactsDir?: string;
	readonly notifier?: EvalDetachedCellNotifier;
	/** Wall-clock kill deadline in seconds; defaults to the bash-parity 1800s. */
	readonly hardLimitSeconds?: number;
	/** Kill deadline for a cell's own execution time in seconds; a per-call `timeout` replaces it. Defaults to 300s. */
	readonly runBudgetSeconds?: number;
	/** Global detached-cell capacity; defaults to 15. Full capacity keeps new cells foreground. */
	readonly maxDetachedCells?: number;
	/** Estimated in-memory byte budget for settled-cell snapshots kept for peek/list; 0 keeps only the count cap. */
	readonly retainedResultsBytes?: number;
	/** Disk budget for settled-cell images spilled under `artifactsDir`; 0 keeps only the count cap. */
	readonly retainedImagesBytes?: number;
	readonly onStatusChange?: (entries: readonly EvalDetachedCellStatusEntry[]) => void;
	/** Receives a full per-source liveness snapshot on every detached-cell transition; used by the goal builtin. */
	readonly onWakeSourceState?: (state: WakeSourceState) => void;
	/**
	 * Records a cell as a background job of the turn it detached in (the engine's `ctx.registerRunBackgroundJob`), so
	 * `interrupt { background: "stop" }` stops and names it even though that turn's abort ends it too (senpi#7984).
	 * Returns the release, called once the cell ended.
	 */
	readonly registerRunJob?: (job: DetachedCellRunJob) => () => void;
	readonly now?: () => number;
}

/** A detached cell as one of its turn's background jobs; `stop` ends it without waking the session. */
export interface DetachedCellRunJob {
	readonly kind: "eval_cell";
	readonly id: string;
	readonly description?: string;
	stop(): Promise<void>;
}
