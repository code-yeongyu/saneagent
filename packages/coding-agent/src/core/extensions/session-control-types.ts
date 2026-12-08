/**
 * The extension-facing contract of a session's control surface: how another session's message is
 * ADMITTED into this one, what the runtime remembers about admissions, and how an extension exposes
 * the session on a control endpoint and is woken to drain its inbox.
 *
 * The delivery authority lives outside the engine (omo's gateway store); the engine owns the two
 * things only it can answer atomically - whether the runtime took a message, and whether its
 * transcript entry is written. Nothing here holds a queue of its own: an admitted delivery sits in
 * the runtime's steering or follow-up queue exactly like a user's queued message.
 */

import type { HoldKind } from "../engine-turn-hold.ts";
import type { EngineTurnCap } from "../engine-turn-limit.ts";
import type { RelocationRequest, RelocationRequestResult, RelocationTargetsResult } from "../session-relocation.ts";

export type {
	RelocationRequest,
	RelocationRequestResult,
	RelocationTarget,
	RelocationTargetsResult,
} from "../session-relocation.ts";
export { RELOCATION_TOOL_NAMES } from "../session-relocation.ts";

/** Why a `session_control_wake` fired. */
export type SessionControlWakeReason =
	| "idle"
	| "submission"
	| "draft_cleared"
	| "command"
	| "inbox"
	| "emitted"
	| "continue";

/**
 * Fired on every edge after which an inbox drain may have work: the session went idle, the user
 * submitted or cleared the editor, a `wake` command arrived, the inbox directory changed, an admitted
 * delivery reached the transcript, or the process continued after a stop. Wakes that arrive while a
 * drain runs are coalesced into one more pass; `reasons` lists every edge the pass covers and
 * `reason` is the one a held delivery cares about most.
 */
export interface SessionControlWakeEvent {
	readonly type: "session_control_wake";
	readonly reason: SessionControlWakeReason;
	readonly reasons: readonly SessionControlWakeReason[];
	/** Deliveries a `wake` command named; absent for every other edge. */
	readonly delivery_ids?: readonly string[];
}

/**
 * A delivery another session sent was admitted into this session's runtime (started, queued, steered or held), emitted
 * at admission, before any turn takes it. Once per delivery id; never for a refused delivery. It carries only the
 * delivery's id and the text the model will read.
 */
export interface ExternalMessageAdmittedEvent {
	readonly type: "external_message_admitted";
	readonly delivery_id: string;
	readonly text: string;
}

/**
 * How a delivery reaches the session. `steer` and `followUp` start a turn on an idle session or join the running one.
 * `notice` never starts a turn and never adds one (senpi#7964): its entry is written into the transcript without a run,
 * at once on an idle session or at the running run's next tool boundary, and the next turn, whatever starts it, reads it.
 */
export type ExternalDeliverAs = "steer" | "followUp" | "notice";

/**
 * Who sent a delivery, for the surfaces a human reads: another session (by id, with the name it had
 * when it sent), the command line, or an external chat. The model reads `text`; this is not shown
 * to it.
 */
export type SessionControlSender =
	| { readonly kind: "agent"; readonly session_id: string; readonly name?: string }
	| { readonly kind: "command_line"; readonly user?: string }
	| { readonly kind: "external"; readonly platform: string; readonly author?: string };

/**
 * The remote device a delivery's RPC connection speaks for, stamped by the engine from the connection it arrived on
 * (senpi#6233). It is never taken from a caller's record or an extension's input, so it is the one provenance on a
 * delivery that a remote caller cannot write.
 */
export interface SessionControlRemoteOrigin {
	readonly deviceId: string;
	readonly deviceName?: string;
}

export interface AdmitExternalMessageInput {
	readonly delivery_id: string;
	readonly text: string;
	/** Who sent it; a delivery without one renders as a generic remote message. */
	readonly sender?: SessionControlSender;
	/** The message as its sender wrote it, for human surfaces; `text` keeps the provenance the model reads. */
	readonly display_text?: string;
	readonly deliverAs: ExternalDeliverAs;
	/** The `turn_epoch` the sender observed; a steer is admitted only while it is still current. */
	readonly expected_turn_id?: number;
	/**
	 * What an idle session does with it: `start` (the default) starts a turn, `queue` enqueues it for the next
	 * turn, like an RPC `steer`/`follow_up` with `whenIdle: "queue"`.
	 */
	readonly whenIdle?: "start" | "queue";
	/**
	 * The turn number a gateway reserved for this follow-up (`reserveTurnsThrough`): it starts its own turn at exactly
	 * that number, or is answered `busy` and nothing happens (oh-my-openagent#15871). A number a run already took is
	 * answered `turn_conflict`: the gateway reserves a fresh one, so no turn id is ever issued twice.
	 */
	readonly start_turn_epoch?: number;
}

/**
 * - `started`   the session was idle: the delivery starts a turn
 * - `queued`    mid-turn follow-up: enqueued once into the runtime's follow-up queue; or a `notice`, written without a
 *               turn (idle at once, busy at the next tool boundary), with `queue_position` `null` once it is written
 * - `steered`   mid-turn steer at the current epoch: enqueued once into the steering queue
 * - `turn_conflict`    the sender's epoch is stale (or a steer named none)
 * - `held_draft`       input the user submitted has not reached the runtime yet: nothing was enqueued; retry on the
 *                      next edge. A draft still in the composer never holds a delivery (senpi#7043). A relayed
 *                      follow-up or notice (one from another machine, naming no turn) is answered `queued` instead:
 *                      the engine keeps it and admits it at that edge itself, so its sender need not re-send (senpi#6258)
 * - `held`             idle under a hold a peer cannot release (a person's Stop, an interrupted run, a parent's run
 *                      hold; `holds` names them): kept as a held notice, it starts once released (senpi#6490). Or
 *                      stopped by the engine-turn cap (`engine_turn_cap` names it): recorded without a turn, it is
 *                      answered by the turn that a person's message or Resume starts (senpi#7138)
 * - `already_admitted` this runtime already holds or already wrote this `delivery_id`
 * - `busy`             a `start_turn_epoch` delivery that cannot open its own turn now (a run is active or starting, or
 *                      a hold or the engine-turn cap would keep it): nothing was enqueued; it stays with its sender
 */
export type ExternalAdmissionKind =
	| "started"
	| "queued"
	| "steered"
	| "turn_conflict"
	| "held_draft"
	| "held"
	| "already_admitted"
	| "busy";

export interface ExternalAdmissionResult {
	readonly queue_position?: number | null;
	readonly hold?: import("../../modes/rpc/session-row-hold.ts").SessionRowHold;
	readonly kind: ExternalAdmissionKind;
	readonly turn_epoch: number;
	/** `held` only: the kinds of the holds that keep the delivery. */
	readonly holds?: readonly HoldKind[];
	/** `held` only: the engine-turn cap that stopped the delivery's turn. */
	readonly engine_turn_cap?: EngineTurnCap;
}

/** Why admission is held: `draft` is input the user submitted that the runtime has not taken yet. */
export type AdmissionHoldReason = "draft";

/** Read-only admission pre-check: calling it changes nothing. */
export interface SessionAdmissionGate {
	readonly can_admit: boolean;
	readonly hold_reason?: AdmissionHoldReason;
	readonly editor_revision: number;
	readonly turn_epoch: number;
}

/**
 * The process-lifetime admission ledger: `pending` = held by this runtime (either queue, or a
 * started turn whose entry is not written yet), `emitted` = transcript entry written, `failed`
 * (present only when non-empty) = the session file refused the entry: not held, still with its
 * sender, and `already_admitted` until the run that refused it has settled with the file writable.
 */
export interface AdmittedDeliveries {
	readonly pending: readonly string[];
	readonly emitted: readonly string[];
	readonly failed?: readonly FailedDelivery[];
}

/** A delivery whose transcript entry the session file refused, and that write's error message. */
export interface FailedDelivery {
	readonly delivery_id: string;
	readonly error: string;
}

export interface SessionControlAdmission {
	readonly delivery_id: string;
	readonly kind: ExternalAdmissionKind;
}

export interface SessionControlDrainResult {
	readonly admitted?: readonly SessionControlAdmission[];
}

export type SessionControlDrain = (
	event: SessionControlWakeEvent,
) => SessionControlDrainResult | undefined | Promise<SessionControlDrainResult | undefined>;

export interface RegisterControlEndpointOptions {
	/** Directory whose entry creations/deletions wake the drain (`reason: "inbox"`). Created 0700 when missing. */
	readonly inboxDir: string;
	readonly drain: SessionControlDrain;
	/**
	 * Asked once at clean exit: whether anything outside the transcript still names this session.
	 * A session whose file holds only its header is removed exactly when this answers `false`
	 * (or is not supplied); a referenced one keeps its file so its id survives the exit.
	 */
	readonly isSessionReferenced?: () => boolean | Promise<boolean>;
}

export type SessionControlRegistration =
	| { readonly status: "registered"; readonly socket: string; readonly dispose: () => Promise<void> }
	| { readonly status: "unsupported"; readonly reason: "unsupported_platform" | "unsupported_mode" }
	| { readonly status: "failed"; readonly reason: string };

/** `pi.session`: the session control surface. */
export interface SessionControlActions {
	/** POSIX interactive sessions only; anything else answers `unsupported` and registers nothing. */
	registerControlEndpoint(options: RegisterControlEndpointOptions): Promise<SessionControlRegistration>;
	admissionGate(): SessionAdmissionGate;
	/**
	 * Throws once a host started handing the session over, and throws an error whose `code` is `held_deliveries_full`
	 * while the session holds `MAX_HELD_PEER_DELIVERIES` peer deliveries: either way nothing is written and the delivery
	 * stays with the caller (senpi#7628).
	 */
	admitExternalMessage(input: AdmitExternalMessageInput): ExternalAdmissionResult;
	listAdmittedDeliveries(): AdmittedDeliveries;
	/** Turn numbers up to `epoch` are promised to queued follow-ups: no other turn takes them. */
	reserveTurnsThrough(epoch: number): void;
	/** The session issued turn numbers up to `epoch` before this engine started: none is issued again. */
	restoreTurnEpoch(epoch: number): void;
	/** Writes the session header now, so the session id is durable before anything exposes it. */
	persistHeaderNow(): Promise<void>;
	/** Whether the session's host offers continuing it on another computer right now. */
	relocationOffered(): boolean;
	/** The computers the session's host offers to continue on; `unavailable` when no host offers any. */
	relocationTargets(signal?: AbortSignal): Promise<RelocationTargetsResult>;
	/** Asks the host to continue this session on `target` once the current turn ends; never interrupts it. */
	requestRelocation(request: RelocationRequest, signal?: AbortSignal): Promise<RelocationRequestResult>;
}

/** `customType` of the transcript entry an admitted delivery becomes. */
export const SESSION_CONTROL_DELIVERY_TYPE = "session_control_delivery";

/** `details` of that entry: the `delivery_id` is the on-disk proof the delivery was applied. */
export interface SessionControlDeliveryDetails {
	readonly delivery_id: string;
	readonly source: "session_control";
	readonly deliverAs: ExternalDeliverAs;
	readonly sender?: SessionControlSender;
	readonly display_text?: string;
	/** Engine-stamped: the remote device the admitting connection speaks for. */
	readonly remote_origin?: SessionControlRemoteOrigin;
	/** Engine-stamped: the thread-chain hop count the delivery was admitted at; a folded turn's highest hop. */
	readonly chain_count?: number;
	/**
	 * Engine-written on a turn that carried several held deliveries of one speaker: the ones after `delivery_id`, in
	 * admission order. The entry settles all of them (senpi#7628).
	 */
	readonly folded_delivery_ids?: readonly string[];
}

/** The engine-stamped remote device a delivery's `details` names, when it names a well-formed one. */
export function sessionControlRemoteOriginOf(details: unknown): SessionControlRemoteOrigin | undefined {
	if (!isSessionControlDeliveryDetails(details) || typeof details.remote_origin !== "object") return undefined;
	const origin: Record<string, unknown> = { ...details.remote_origin };
	if (typeof origin.deviceId !== "string" || origin.deviceId === "") return undefined;
	return typeof origin.deviceName === "string" && origin.deviceName !== ""
		? { deviceId: origin.deviceId, deviceName: origin.deviceName }
		: { deviceId: origin.deviceId };
}

/** The sender a delivery's `details` names, when it names a well-formed one. */
export function sessionControlSenderOf(details: unknown): SessionControlSender | undefined {
	if (!isSessionControlDeliveryDetails(details) || typeof details.sender !== "object" || details.sender === null)
		return undefined;
	const sender: Record<string, unknown> = { ...details.sender };
	const optional = (key: string) => (typeof sender[key] === "string" ? { [key]: sender[key] as string } : {});
	if (sender.kind === "agent" && typeof sender.session_id === "string") {
		return { kind: "agent", session_id: sender.session_id, ...optional("name") };
	}
	if (sender.kind === "command_line") return { kind: "command_line", ...optional("user") };
	if (sender.kind === "external" && typeof sender.platform === "string") {
		return { kind: "external", platform: sender.platform, ...optional("author") };
	}
	return undefined;
}

/** Whether a custom-message `details` value proves it came through session-control admission. */
export function isSessionControlDeliveryDetails(value: unknown): value is SessionControlDeliveryDetails {
	if (typeof value !== "object" || value === null) return false;
	if (!("delivery_id" in value) || typeof value.delivery_id !== "string") return false;
	if (!("source" in value) || value.source !== "session_control") return false;
	return (
		"deliverAs" in value &&
		(value.deliverAs === "steer" || value.deliverAs === "followUp" || value.deliverAs === "notice")
	);
}
