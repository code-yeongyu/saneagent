import { isSessionArchived } from "../../core/session-archived.ts";
import { readSessionSettled, settledFields } from "../../core/session-settled.ts";
import { liveSessionWritePaths } from "../../core/session-write-reservation.ts";
import { buildRpcSessionState } from "./connection-handler.ts";
import { isHandoffBusy } from "./handoff-activity.ts";
import { canonicalSessionPath } from "./session-path-key.ts";
import { outsideThisMachine } from "./session-path-on-this-machine.ts";
import type { RpcSessionEntry } from "./session-registry.ts";
import type { WorkerSnapshot } from "./session-worker-protocol.ts";
import { liveRowHold } from "./session-status-source.ts";

/** The worker isolate's whole-state snapshot of its one session, built only when a message carries it. */
export function workerSnapshot(entry: RpcSessionEntry | undefined): WorkerSnapshot {
	if (!entry?.runtime) throw new Error("Session runtime is not ready");
	const session = entry.runtime.session;
	const sessionPath = session.sessionFile ? canonicalSessionPath(session.sessionFile, outsideThisMachine) : undefined;
	// The host releases every granted path this list omits, so it must name each writer
	// still alive in this isolate, plus the session the runtime currently writes.
	const live = new Set(liveSessionWritePaths().map((path) => canonicalSessionPath(path, outsideThisMachine)));
	if (sessionPath) live.add(sessionPath);
	const hold = liveRowHold(session);
	return {
		...(hold && { hold }),
		state: buildRpcSessionState(session),
		sessionPath,
		liveSessionPaths: [...live],
		busy: session.isSessionBusy,
		handoffBusy: isHandoffBusy(session.activitySnapshot),
		streaming: session.isStreaming,
		archived: isSessionArchived(session.sessionManager),
		...(entry.profile.persona !== undefined ? { persona: entry.profile.persona } : {}),
		...settledFields(readSessionSettled(session.sessionManager)),
	};
}
