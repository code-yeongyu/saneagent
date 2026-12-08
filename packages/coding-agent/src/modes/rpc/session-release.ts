/**
 * `release_session`: a host hands one of its sessions to a runtime outside it - `omo daemon adopt`
 * resumes it in a local terminal with `senpi --session <session_path>`.
 *
 * The hand-over is a teardown, not a transfer: nothing is replayed, the runtime is disposed and the
 * path reservation is released (the in-process one and the cross-generation claim), so the next
 * process to write the file is the one the caller starts. Before that the transcript gains one
 * `session_released` entry - a `custom` bookkeeping entry the model never sees - so the file itself
 * records which host let go of it and when. Clients still attached (only with `force`) receive
 * `session_closed { reason: "released" }`, which tells them NOT to reopen the path here.
 *
 * A session is released only when it is QUIET: no agent run, no prompt still in preflight, no queued user
 * input, no admitted delivery waiting to be written, no bash, compaction or barrier-held session work (the fields the
 * handoff park judges by), and no other request for the session in flight on any connection. Anything
 * else would write the file after the new writer took it. Busy is refused with nothing changed -
 * `turn_active` when a turn is running or about to start, `session_busy` for other work, both naming
 * the signals in `errorData.busy` - unless `interrupt` is set: then the run and any bash are aborted,
 * the release waits (bounded) for the run to go idle and for the other requests and prompts to
 * settle, and checks again. The last check and the close claim run in one synchronous step, so a
 * command routed after it finds the session closing, and work started before it is seen by it.
 * Also refused while clients are attached (`attached`, unless `force`) and for a session this host
 * cannot hand over (`release_unsupported`: a worker isolate owns the runtime, or there is no file).
 */
import { rm } from "node:fs/promises";
import type { AgentSession } from "../../core/agent-session.ts";
import { isMoveId, isPlainId, parseMoveId } from "../../core/session-move/bundle.ts";
import { STATE_ATTEMPT_FIELD } from "../../core/session-move/extension-state.ts";
import { assertValidSessionId } from "../../core/session-manager.ts";
import { SessionMovedAwayError } from "../../core/session-move/ownership.ts";
import { isHandoffBusy } from "./handoff-activity.ts";
import { sealedForMove, stageMoveRelease } from "./session-release-move.ts";
import {
	RPC_ERROR_ATTACHED,
	RPC_ERROR_HOST_DRAINING,
	RPC_ERROR_INVALID_RELEASE_REASON,
	RPC_ERROR_INVALID_SESSION_ID,
	RPC_ERROR_RELEASE_FAILED,
	RPC_ERROR_RELEASE_UNSUPPORTED,
	RPC_ERROR_SESSION_BUSY,
	RPC_ERROR_SESSION_CLOSING,
	RPC_ERROR_SESSION_MISMATCH,
	RPC_ERROR_TURN_ACTIVE,
	type RpcCommand,
	type RpcResponse,
} from "./rpc-types.ts";
import { RPC_INBOUND_LIMITS } from "./method-classes-schema-fields.ts";
import type { RpcSessionEntry } from "./session-registry.ts";
import {
	abortAndSettle,
	NOTHING_DROPPED,
	type ReleaseDropped,
	type ReleaseSettlePort,
	takeQueuedInput,
} from "./session-release-interrupt.ts";

/** `customType` of the transcript entry a release appends. */
export const SESSION_RELEASED_ENTRY_TYPE = "session_released";

export type ReleaseSessionCommand = Extract<RpcCommand, { type: "release_session" }>;

/** What `pi.session.admitExternalMessage` throws once a release has closed admission. */
export const RELEASED_ADMISSION_CLOSED =
	"release_session handed this session to another runtime; deliver there instead (admission is closed here)";

/** `errorData.hint` of a refusal whose `busy` names `queued`: only an interrupt hands that input back. */
export const RELEASE_QUEUED_HINT =
	"queued user input is still owed a turn; release with interrupt: true to take it out and receive it in dropped.user_messages";

export type ReleaseBusySignal =
	| "turn"
	| "prompt"
	| "queued"
	| "delivery"
	| "bash"
	| "compaction"
	| "session_work"
	| "background"
	| "activity"
	| "request";

/** What the router lends a release: its lookup, its request accounting, and the park teardown. */
export interface SessionReleasePort extends ReleaseSettlePort {
	readonly draining: () => boolean;
	readonly hostInstance: string | undefined;
	/** The live entry, or a throw carrying the wire code (`unknown_session`, `session_closing`). */
	lookup(sessionId: string): RpcSessionEntry;
	code(cause: unknown): string;
	/** Requests for the session in flight on any connection, the release itself not counted. */
	otherRequests(sessionId: string): number;
	/** Caller holds are already authorized; force is required only for OTHER attachments. */
	otherAttachments(sessionId: string): number;
	/**
	 * Claims every attachment and tears the session down, sealing it as released. Its claim is taken
	 * before its first await. `false` when another close already owns the entry.
	 */
	tearDown(sessionId: string, sessionPath: string): Promise<boolean>;
}

interface Releasable {
	readonly session: AgentSession;
	readonly sessionPath: string;
	readonly attachments: number;
}

export async function releaseSession(port: SessionReleasePort, command: ReleaseSessionCommand): Promise<RpcResponse> {
	// Export and the receiver's ledger accept only a plain move id; a release under any other id could never finish.
	const validMove = command.reason === "move" && isMoveId(command.moveId);
	if (command.reason !== "takeover" && !validMove) return refusal(command.id, RPC_ERROR_INVALID_RELEASE_REASON);
	if (command.expectSessionId !== undefined && !isDurableId(command.expectSessionId))
		return refusal(command.id, RPC_ERROR_INVALID_SESSION_ID, {
			detail:
				"expectSessionId is the durable id of the session (get_state's sessionId); an absent field means no expectation",
		});
	if (port.draining()) return refusal(command.id, RPC_ERROR_HOST_DRAINING);
	const first = releasable(port, command, undefined, "first lookup");
	if (!("session" in first)) return first;
	// Read once, before any wait: what an interrupt takes came out of this session, and the object's id is not read again.
	const beganOn = first.session.sessionManager.getSessionId();
	// The seal records the session's own id, which the bundle and the receiver use as a folder name: a move of a session
	// whose id is not a plain id is refused here, before anything is interrupted or sealed (never sanitized).
	if (command.reason === "move" && !isPlainId(beganOn)) {
		return refusal(command.id, RPC_ERROR_RELEASE_UNSUPPORTED, { detail: "session_id_not_plain" });
	}
	const busy = busySignals(port, command.sessionId, first.session, true);
	const interrupted = busy.length > 0;
	if (interrupted && command.interrupt !== true) {
		return refusal(command.id, busyCode(busy), {
			attachments: first.attachments,
			...busyData(busy),
			...backgroundData(first.session, busy),
		});
	}
	// Admission closes below (for the interrupt, or at the claim). Every answer except a release reopens it
	// on the session the host keeps, and a throw is answered `release_failed` rather than left unanswered.
	const admission = first.session.externalAdmission;
	let dropped = NOTHING_DROPPED;
	// What a successful move release answers: a refusal hands back only `dropped`, this attempt's take (senpi#6474).
	let owed = NOTHING_DROPPED;
	let answer: RpcResponse | undefined;
	let stagedState: { readonly attempt: string; readonly dir: string } | undefined;
	let sealed = false;
	try {
		if (interrupted) {
			admission.close(RELEASED_ADMISSION_CLOSED);
			const taken = takeQueuedInput(first.session);
			const handedBack = await abortAndSettle(port, command.sessionId, first.session);
			dropped = { ...taken, deliveries: [...taken.deliveries, ...handedBack] };
			owed = dropped;
			// What the clear retired is on disk before `session_released` seals the file (senpi#3549).
			await first.session.whenQueueClearRecorded();
		}
		// A never-written session gets its file here, before the final check: its `session_released` entry
		// must reach disk, and a header write that fails is this release's failure, never a stray rejection.
		// A written session awaits nothing, so its claim stays in the same turn as the request that asked.
		const manager = first.session.sessionManager;
		if (!manager.isTranscriptFlushed()) await manager.persistHeaderNow();
		// A move takes the extensions' out-of-folder state and the input this release took with it (see stageMoveRelease).
		if (command.reason === "move") {
			const staged = await stageMoveRelease(first.session, first.sessionPath, parseMoveId(command.moveId), dropped);
			stagedState = staged.stagedState;
			owed = staged.owed;
		}
		answer = await claimAndRelease(
			port,
			command,
			first.session,
			beganOn,
			interrupted,
			{ dropped, owed },
			stagedState?.attempt,
			() => {
				sealed = true;
			},
		);
		return answer;
	} catch (cause) {
		if (cause instanceof SessionMovedAwayError) {
			answer = refusal(command.id, cause.code, {
				detail: cause.message,
				...(interrupted ? { interrupted: true, dropped, taken_from: beganOn } : {}),
			});
			return answer;
		}
		answer = refusal(command.id, RPC_ERROR_RELEASE_FAILED, {
			detail: cause instanceof Error ? cause.message : String(cause),
			...(interrupted ? { interrupted: true, dropped, taken_from: beganOn } : {}),
		});
		return answer;
	} finally {
		if (answer?.success !== true) {
			admission.reopen();
			// A move refused before its seal is abandoned: what its export staged is never bundled, and a retry stages
			// afresh. Once the seal names this attempt, its folder is the move's state and stays for export.
			if (stagedState !== undefined && !sealed) await rm(stagedState.dir, { recursive: true, force: true });
		}
	}
}

/**
 * The final check and the release. After an interrupt every refusal carries `interrupted` and `dropped`:
 * the queues were already emptied, so what they held must reach the caller whatever the answer.
 */
async function claimAndRelease(
	port: SessionReleasePort,
	command: ReleaseSessionCommand,
	first: AgentSession,
	beganOn: string,
	interrupted: boolean,
	{ dropped, owed }: { readonly dropped: ReleaseDropped; readonly owed: ReleaseDropped },
	stateAttempt: string | undefined,
	onSealed: () => void,
): Promise<RpcResponse> {
	// After an interrupt every refusal says which session the taken input came out of: the one this release began on.
	const taken = interrupted ? { interrupted: true, dropped, taken_from: beganOn } : undefined;
	const ready = releasable(port, command, taken, first);
	if (!("session" in ready)) return ready;
	// After an interrupt, live background work (terminal jobs, monitors, detached cells) ends with the teardown below and is
	// named in the answer and the entry; a quiet release refuses it instead (senpi#6499).
	const stillBusy = busySignals(port, command.sessionId, ready.session, !interrupted);
	const ended = interrupted ? [...ready.session.activeWakeSources] : [];
	if (stillBusy.length > 0) {
		return refusal(command.id, busyCode(stillBusy), {
			attachments: ready.attachments,
			...busyData(stillBusy),
			interrupted,
			...taken,
		});
	}
	// The seal records the id of the session it seals, which an interrupt's awaits may have replaced since the
	// first check: a move seals only a plain id (senpi#3680).
	if (command.reason === "move" && !isPlainId(ready.session.sessionManager.getSessionId())) {
		return refusal(command.id, RPC_ERROR_RELEASE_UNSUPPORTED, { detail: "session_id_not_plain", ...taken });
	}
	// From here to the close claim nothing awaits: a drain pass still running admits nothing more, so a
	// delivery it had not admitted stays with its sender and reaches the next owner.
	const admission = ready.session.externalAdmission;
	admission.close(RELEASED_ADMISSION_CLOSED);
	// A release of a session an earlier release of this same move already sealed (senpi#3962's asked-again
	// release) re-answers it: the seal already on the file stands, and writing a second one would be refused.
	if (command.reason !== "move" || !sealedForMove(ready.session, command.moveId)) {
		try {
			// On disk or not at all: a failed write leaves no entry a later append could chain onto.
			ready.session.sessionManager.appendCustomEntry(SESSION_RELEASED_ENTRY_TYPE, {
				reason: command.reason,
				...(command.reason === "move"
					? {
							move_id: command.moveId,
							// The export bundles only this attempt's staged state: a late write from an earlier one never travels.
							...(stateAttempt === undefined ? {} : { [STATE_ATTEMPT_FIELD]: stateAttempt }),
							target: command.target ?? "",
							session_id: ready.session.sessionManager.getSessionId(),
						}
					: {}),
				interrupted,
				...(ended.length === 0 ? {} : { ended_background: ended }),
				attachments: ready.attachments,
				host_instance: port.hostInstance ?? null,
				released_at: new Date().toISOString(),
			});
		} catch (cause) {
			admission.reopen();
			throw cause;
		}
	}
	onSealed();
	if (!(await port.tearDown(command.sessionId, ready.sessionPath))) {
		return refusal(command.id, RPC_ERROR_SESSION_CLOSING, taken);
	}
	return {
		id: command.id,
		type: "response",
		command: "release_session",
		success: true,
		data: {
			released: true,
			session_path: ready.sessionPath,
			session_id: ready.session.sessionManager.getSessionId(),
			attachments: ready.attachments,
			dropped: owed,
			...(ended.length === 0 ? {} : { ended: { background: ended } }),
		},
	};
}

function busySignals(
	port: SessionReleasePort,
	sessionId: string,
	session: AgentSession,
	background: boolean,
): ReleaseBusySignal[] {
	const activity = session.activitySnapshot;
	const signals: ReleaseBusySignal[] = [];
	if (activity.isStreaming) signals.push("turn");
	if (port.pendingPrompts(sessionId).length > 0) signals.push("prompt");
	// Queued user input outlives its run (a steer can end the stream it was aimed at): it is still owed a turn.
	if (session.pendingMessageCount > 0) signals.push("queued");
	if (session.externalAdmission.list().pending.length > 0) signals.push("delivery");
	if (activity.isBashRunning) signals.push("bash");
	if (activity.isCompacting) signals.push("compaction");
	if (activity.hasSessionWork) signals.push("session_work");
	// A live wake source is work a teardown ends (senpi#6499): the handoff park lets it resume on reopen, a release does not.
	if (background && activity.hasActiveWakeSource) signals.push("background");
	// The handoff park's predicate decides; a source added to it later is not missed here.
	if (signals.length === 0 && isHandoffBusy(activity)) signals.push("activity");
	if (port.otherRequests(sessionId) > 0) signals.push("request");
	return signals;
}

function busyData(signals: readonly ReleaseBusySignal[]): Readonly<Record<string, unknown>> {
	return signals.includes("queued")
		? { busy: signals, retry_with: { interrupt: true }, hint: RELEASE_QUEUED_HINT }
		: { busy: signals };
}

/** The wake sources a `background` refusal names, so the caller knows what a release would end. */
function backgroundData(
	session: AgentSession,
	signals: readonly ReleaseBusySignal[],
): Readonly<Record<string, unknown>> {
	return signals.includes("background") ? { background: [...session.activeWakeSources] } : {};
}

function busyCode(signals: readonly ReleaseBusySignal[]): string {
	return signals.some(
		(signal) => signal === "turn" || signal === "prompt" || signal === "queued" || signal === "delivery",
	)
		? RPC_ERROR_TURN_ACTIVE
		: RPC_ERROR_SESSION_BUSY;
}

/**
 * `taken`: what an interrupt already took out of the session, merged into any refusal's `errorData`.
 * `began`: required, so no caller can leave the replaced-session check out by omission: the first lookup says so, and
 * every later lookup passes the session the release began on.
 */
function releasable(
	port: SessionReleasePort,
	command: ReleaseSessionCommand,
	taken: Readonly<Record<string, unknown>> | undefined,
	began: AgentSession | "first lookup",
): Releasable | RpcResponse {
	const refuse = (code: string, data?: Readonly<Record<string, unknown>>): RpcResponse =>
		refusal(command.id, code, data || taken ? { ...data, ...taken } : undefined);
	let entry: RpcSessionEntry;
	try {
		entry = port.lookup(command.sessionId);
	} catch (cause) {
		return refuse(port.code(cause));
	}
	if (entry.state !== "open") return refuse(RPC_ERROR_SESSION_CLOSING);
	const session = entry.runtime?.session;
	if (session === undefined) return refuse(RPC_ERROR_RELEASE_UNSUPPORTED, { detail: "worker_runtime" });
	// Compared at both lookups: before anything is taken out of the session, and again in the synchronous step that seals.
	// After an interrupt, what was taken came out of the expected session, which the handle no longer names.
	const expected = command.expectSessionId;
	if (expected !== undefined && session.sessionManager.getSessionId() !== expected)
		return refuse(RPC_ERROR_SESSION_MISMATCH, { expected });
	// The session behind the route was replaced while this release awaited (a move's export, an interrupt's settle, a
	// first header write). What was staged and taken belongs to the session the release began on: nothing is sealed on
	// its successor, whether or not the caller sent `expectSessionId` (senpi#6484). Checked before the `attached` and
	// busy checks: either refusal invites a retry (with `force`, or later), and that retry would release the successor.
	if (began !== "first lookup" && session !== began)
		return refuse(RPC_ERROR_SESSION_MISMATCH, {
			detail: "the session behind this route was replaced while the release was in progress; nothing was released",
			...(expected === undefined ? {} : { expected }),
		});
	// The file of the session this release acts on, read from that session and never from the host's record of the handle:
	// the answer, the staged state and the teardown name what was sealed (senpi#6484).
	const sessionPath = session.sessionFile;
	if (sessionPath === undefined) return refuse(RPC_ERROR_RELEASE_UNSUPPORTED, { detail: "no_session_file" });
	const elsewhere = port.otherAttachments(command.sessionId);
	if (elsewhere > 0 && command.force !== true) return refuse(RPC_ERROR_ATTACHED, { attachments: elsewhere });
	return { session, sessionPath, attachments: entry.attachments };
}

function isDurableId(value: unknown): value is string {
	if (typeof value !== "string" || value.length > RPC_INBOUND_LIMITS.identifierCharacters) return false;
	try {
		assertValidSessionId(value);
		return true;
	} catch {
		return false;
	}
}

function refusal(id: string | undefined, code: string, data?: Readonly<Record<string, unknown>>): RpcResponse {
	return {
		id,
		type: "response",
		command: "release_session",
		success: false,
		error: code,
		...(data && { errorCode: code, errorData: data }),
	};
}
