/**
 * `interrupt { background: "stop" }` stops the session's whole live background set (senpi#7862): every background bash
 * session, whichever turn (or none) started it, and every detached eval cell, each with its process tree. Stopped work
 * never starts a turn: its notice waits for the next one.
 */
import type { AgentSession } from "../../core/agent-session.ts";
import { ExtensionRpcRequestNotFoundError } from "../../core/extensions/runner.ts";
import type { RunBackgroundStopOutcome } from "../../core/run-background-jobs.ts";

export interface StoppedBackgroundWork {
	/** `bash`: a background bash session (`bash_session` in the set); `eval_cell`: a detached eval cell. */
	readonly kind: "bash" | "eval_cell";
	readonly id: string;
	readonly description?: string;
}

export interface FailedBackgroundWork extends StoppedBackgroundWork {
	readonly reason: string;
}

export interface BackgroundStopOutcome {
	readonly stopped: readonly StoppedBackgroundWork[];
	readonly failed: readonly FailedBackgroundWork[];
}

const NOTHING_STOPPED: BackgroundStopOutcome = { stopped: [], failed: [] };

/** codemode's handler for the engine's background stop; the name is the cross-package contract. */
const EVAL_CELLS_STOP_ALL = "eval_cells.stop_all";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function evalCell(entry: Record<string, unknown>): StoppedBackgroundWork | undefined {
	if (typeof entry.cellId !== "string") return undefined;
	return {
		kind: "eval_cell",
		id: entry.cellId,
		...(typeof entry.summary === "string" ? { description: entry.summary } : {}),
	};
}

/** Parses codemode's answer at the package boundary; an entry of the wrong shape is dropped, never guessed at. */
function parseEvalStop(data: unknown): BackgroundStopOutcome {
	const entries = (key: "stopped" | "failed"): Record<string, unknown>[] => {
		const list = isRecord(data) ? data[key] : undefined;
		return Array.isArray(list) ? list.filter(isRecord) : [];
	};
	const stopped = entries("stopped").flatMap((entry) => evalCell(entry) ?? []);
	const failed = entries("failed").flatMap((entry) => {
		const cell = evalCell(entry);
		const reason = typeof entry.reason === "string" ? entry.reason : "stop failed";
		return cell === undefined ? [] : [{ ...cell, reason }];
	});
	return { stopped, failed };
}

async function stopEvalCells(session: AgentSession): Promise<BackgroundStopOutcome> {
	try {
		return parseEvalStop(await session.extensionRunner.requestRpc(EVAL_CELLS_STOP_ALL, {}));
	} catch (cause) {
		// A session without codemode has no cells to stop.
		if (cause instanceof ExtensionRpcRequestNotFoundError) return NOTHING_STOPPED;
		throw cause;
	}
}

export function mergeStopOutcomes(...outcomes: readonly (RunBackgroundStopOutcome | BackgroundStopOutcome)[]) {
	return {
		stopped: outcomes.flatMap((outcome) => outcome.stopped),
		failed: outcomes.flatMap((outcome) => outcome.failed),
	} satisfies BackgroundStopOutcome;
}

/**
 * Stops every background bash session and detached eval cell of `session` at once. A recorded job in `tried` already
 * failed to stop earlier in the same interrupt and is not tried again until the next one (senpi#6712).
 */
export async function stopBackgroundSet(
	session: AgentSession,
	tried?: readonly StoppedBackgroundWork[],
): Promise<BackgroundStopOutcome> {
	const [bash, cells] = await Promise.all([session.stopAllRunBackgroundJobs(tried), stopEvalCells(session)]);
	return mergeStopOutcomes(bash, cells);
}
