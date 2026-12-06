import { isHandoffBusy } from "./handoff-activity.ts";
import type { RpcSessionEntry, RpcSessionRegistry } from "./session-registry.ts";

export interface DrainVerdicts {
	/** Settled sessions a handoff parks: the successor reopens each by its `sessionPath`. */
	readonly park: readonly string[];
	/**
	 * Settled sessions whose transcript directory is gone. Nothing can reopen them by path, so the
	 * drain ends them as `session_dir_removed` instead of handing out a dead path (senpi#2285).
	 */
	readonly gone: readonly string[];
}

/**
 * One handoff-drain pass's decisions. Every session is judged on its own: a session whose activity
 * cannot be read cannot be proven busy, so it parks like any other (reported through `unreadable`)
 * and never strands the rest on a superseded generation. The pass adds no path resolution of its
 * own: the gone check only stats the directory of the path the registry already holds.
 */
export function selectDrainVerdicts(
	registry: Pick<RpcSessionRegistry, "list" | "peek">,
	inFlight: (sessionId: string) => boolean,
	unreadable: (sessionId: string, cause: unknown) => void,
	directoryRemoved: (sessionFile: string) => boolean,
): DrainVerdicts {
	const park: string[] = [];
	const gone: string[] = [];
	for (const { sessionId, status, sessionPath } of registry.list()) {
		if (status !== "open" || inFlight(sessionId)) continue;
		const entry = registry.peek(sessionId);
		if (!entry || handoffBusy(entry, sessionId, unreadable)) continue;
		if (sessionPath !== undefined && directoryRemoved(sessionPath)) gone.push(sessionId);
		else park.push(sessionId);
	}
	return { park, gone };
}

export type SessionWorkState = "running" | "idle" | "unreadable";

/**
 * Whether one open session is running work right now, or cannot be read (omo#10091 R3).
 * Unlike `selectDrainVerdicts` (which parks an unreadable session so it never strands others),
 * callers deciding whether to end the host or admit input past the handover limit treat an
 * unreadable snapshot explicitly: the stuck cap keeps the host, and the gate refuses input.
 */
export function sessionWork(
	registry: Pick<RpcSessionRegistry, "peek">,
	sessionId: string | undefined,
	onUnreadable: (sessionId: string, cause: unknown) => void = (id, cause) => {
		process.stderr.write(`senpi rpc handover activity of ${id} unreadable: ${String(cause)}\n`);
	},
): SessionWorkState {
	if (sessionId === undefined) return "idle";
	const entry = registry.peek(sessionId);
	if (entry === undefined) return "idle";
	try {
		const snapshot = entry.runtime?.session.activitySnapshot;
		const running = entry.worker?.handoffBusy === true || (snapshot !== undefined && isHandoffBusy(snapshot));
		return running ? "running" : "idle";
	} catch (cause) {
		onUnreadable(sessionId, cause);
		return "unreadable";
	}
}

/** Whether any open session is running work, or has unreadable activity (omo#10091 R3: fail safe, keep host). */
export function holdsRunningWork(
	registry: Pick<RpcSessionRegistry, "list" | "peek">,
	onUnreadable: (sessionId: string, cause: unknown) => void = (sessionId, cause) => {
		process.stderr.write(`senpi rpc handover activity of ${sessionId} unreadable, keeping host: ${String(cause)}\n`);
	},
): boolean {
	return registry.list().some(({ sessionId, status }) => {
		if (status !== "open") return false;
		const state = sessionWork(registry, sessionId, onUnreadable);
		return state === "running" || state === "unreadable";
	});
}

function handoffBusy(
	entry: RpcSessionEntry,
	sessionId: string,
	unreadable: (sessionId: string, cause: unknown) => void,
): boolean {
	try {
		// Both signals are optional: a runtime that does not publish an activity snapshot cannot be
		// proven busy, and a park that waits for a signal the runtime never emits would strand the
		// session on the old generation.
		const snapshot = entry.runtime?.session.activitySnapshot;
		return entry.worker?.handoffBusy === true || (snapshot !== undefined && isHandoffBusy(snapshot));
	} catch (cause) {
		unreadable(sessionId, cause);
		return false;
	}
}

/** One drain pass for the host: logs what it skips, and `undefined` when the pass failed as a whole. */
export function readDrainVerdicts(
	registry: Pick<RpcSessionRegistry, "list" | "peek">,
	inFlight: (sessionId: string) => boolean,
	directoryRemoved: (sessionFile: string) => boolean,
): DrainVerdicts | undefined {
	try {
		return selectDrainVerdicts(
			registry,
			inFlight,
			(sessionId, cause) => {
				process.stderr.write(`senpi rpc handoff activity of ${sessionId} unreadable, parking: ${String(cause)}\n`);
			},
			directoryRemoved,
		);
	} catch (cause) {
		process.stderr.write(`senpi rpc handoff drain pass failed, retrying: ${String(cause)}\n`);
		return undefined;
	}
}
