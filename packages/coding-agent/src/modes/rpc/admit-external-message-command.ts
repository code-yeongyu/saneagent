/**
 * `admit_external_message` (senpi#6233): the session's own `ExternalAdmission.admit`, the call behind
 * `pi.session.admitExternalMessage`. The engine writes its fixed `session_control_delivery` entry: never a user message,
 * never the extension `input` event, never a slash command or prompt template, whatever the text says.
 *
 * What the engine adds comes from the connection the record arrived on (`DeliveryPeer`), never from the record (the
 * security design gate's binding conditions): the device a remote connection speaks for is stamped into the entry's
 * metadata (`details.remote_origin`) while the model reads exactly the text a same-machine delivery carries (senpi#6250:
 * an agent need not know a message crossed devices), the ledger keys the delivery under that device, a `command_line` sender is refused
 * from a remote device, the turn that consumes the delivery takes the connection's origin, the thread-chain guard
 * runs first, and an id the transcript already holds is answered `already_admitted` after a restart too.
 */
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExternalAdmissionKind } from "../../core/extensions/session-control-types.ts";
import { writtenDeliveryIds } from "../../core/delivery-ids.ts";
import { MAX_HELD_PEER_DELIVERIES } from "../../core/engine-turn-hold-notices.ts";
import { ExternalCustodyRefused } from "../../core/external-admission.ts";
import {
	type DeliveryAdmission,
	deliveryUnder,
	messageDigest,
	noteDeliveryAdmitted,
	writtenDeliveriesOf,
	writtenPromptsOf,
} from "./admission-id-book.ts";
import type { ConnectionOrigin, InputTurnMark } from "../../core/turn-origin.ts";
import type {
	RpcAdmitExternalMessageAdmission,
	RpcAdmitExternalMessageCommand,
	RpcAdmitExternalMessageReply,
} from "./admit-external-message-wire.ts";
import { admitInputChain, type ChainRefusal } from "./chain-admission.ts";
import type { RpcRemoteOrigin } from "./remote-origin.ts";
import { ClientAdmissions } from "./client-admissions.ts";
import { RPC_ERROR_SESSION_CLOSING } from "./rpc-error-types.ts";

/** The connection a delivery arrived on, as the host knows it. */
export interface DeliveryPeer {
	/** The remote device the connection speaks for (`ConnectionRoles.originOf`); absent on a plain local connection. */
	readonly origin: RpcRemoteOrigin | undefined;
	readonly connectionOrigin: ConnectionOrigin;
	/** The origin the turn this delivery opens counts as (senpi#6342); the connection's origin when absent. */
	readonly turnOrigin?: ConnectionOrigin;
}

export type AdmitExternalMessageAnswer =
	| { readonly ok: true; readonly data: RpcAdmitExternalMessageReply }
	| { readonly ok: false; readonly refusal: ChainRefusal | { readonly message: string; readonly errorCode: string } };

type AdmittingSession = Pick<AgentSession, "externalAdmission" | "sessionManager" | "settingsManager">;

const SENDER_NOT_ALLOWED = "sender_not_allowed";
const HELD_DELIVERIES_FULL = "held_deliveries_full";
const DELEGATED_ORIGIN_UNKNOWN = "delegated_origin_unknown";
const CANONICAL_TURN_ID = /^(0|[1-9]\d{0,15})$/;

/** The ledger key: a remote device's ids live under that device, a local connection's under its own prefix. */
function ledgerId(deliveryId: string, origin: RpcRemoteOrigin | undefined): string {
	return origin === undefined
		? `rpc:local/${deliveryId}`
		: `device:${encodeURIComponent(origin.deviceId)}/${deliveryId}`;
}

/** What a later prompt under the delivery's id is told: an admission that took the delivery, in the prompt's words. */
function firstAnswer(
	kind: ExternalAdmissionKind,
	epoch: number,
	digest: string,
	ledgerId: string,
): DeliveryAdmission | undefined {
	switch (kind) {
		case "started":
		case "steered":
			return { digest, disposition: "started", turnId: String(epoch), ledgerId };
		case "queued":
		case "held":
			return { digest, disposition: "queued", ledgerId };
		default:
			return undefined;
	}
}

/** The turn a delivery opens: a steer joins the running turn; anything else counts as the connection's turn origin. */
function deliveryTurnMark(command: RpcAdmitExternalMessageCommand, peer: DeliveryPeer): InputTurnMark {
	return command.deliverAs === "steer" ? "join" : (peer.turnOrigin ?? peer.connectionOrigin);
}

export async function admitExternalMessage(
	session: AdmittingSession,
	command: RpcAdmitExternalMessageCommand,
	peer: DeliveryPeer,
): Promise<AdmitExternalMessageAnswer> {
	const chain = admitInputChain(command.chainCount, session.settingsManager);
	if (chain.kind === "refused") return { ok: false, refusal: chain.refusal };
	const { origin } = peer;
	// A delegated connection that names no device is never treated as this machine's own: it is refused (fail closed).
	if (peer.connectionOrigin === "delegated" && origin === undefined)
		return {
			ok: false,
			refusal: {
				message: `${DELEGATED_ORIGIN_UNKNOWN}: a delegated connection that names no remote device cannot admit a delivery`,
				errorCode: DELEGATED_ORIGIN_UNKNOWN,
			},
		};
	if (origin !== undefined && command.sender?.kind === "command_line")
		return {
			ok: false,
			refusal: {
				message: `${SENDER_NOT_ALLOWED}: a remote device cannot send as this machine's command line`,
				errorCode: SENDER_NOT_ALLOWED,
			},
		};
	const id = ledgerId(command.deliveryId, origin);
	// Read before the admission checks below, so they and the admit stay one synchronous step.
	const [writtenIds, writtenBook, writtenPrompts] = await Promise.all([
		session.sessionManager.reduceHistory(writtenDeliveryIds),
		writtenDeliveriesOf(session),
		writtenPromptsOf(session),
	]);
	const written = writtenIds.has(id);
	const admission = session.externalAdmission;
	// A release or a graceful close ended admission (oh-my-openagent#14313): the sender keeps the delivery, typed.
	if (admission.closed !== undefined)
		return { ok: false, refusal: { message: admission.closed, errorCode: RPC_ERROR_SESSION_CLOSING } };
	const answer = (kind: RpcAdmitExternalMessageAdmission["kind"], epoch: number): AdmitExternalMessageAnswer => ({
		ok: true,
		data: { kind, turnId: String(epoch) },
	});
	// One id space with prompts, across every origin (senpi#7479): the same message under an admitted id is that
	// admission, a different one the conflict; either answer names the outcome and the id, nothing of the first message.
	const digest = messageDigest(command.text);
	const prior =
		ClientAdmissions.admittedUnder(session, command.deliveryId) ??
		writtenPrompts.get(command.deliveryId) ??
		deliveryUnder(session, command.deliveryId, writtenBook);
	if (prior !== undefined) {
		const priorDigest = "digest" in prior ? prior.digest : prior.messageDigest;
		if (priorDigest !== undefined && priorDigest !== digest)
			return { ok: true, data: { kind: "id_conflict", deliveryId: command.deliveryId } };
		// A duplicate known only from a reopened transcript has no turn on record: it answers without one (senpi#7479).
		const fromTranscript = "written" in prior && prior.written === true;
		const turnId = prior.turnId ?? (fromTranscript ? undefined : String(admission.turnEpoch));
		// A delivery's resend still answers its own place while it waits (senpi#7590); a prompt's id has none.
		const place = "ledgerId" in prior ? admission.position(prior.ledgerId) : undefined;
		return {
			ok: true,
			data: {
				kind: "already_admitted",
				...(turnId === undefined ? {} : { turnId }),
				...(place === undefined
					? {}
					: { queuePosition: place.queue_position, ...(place.hold && { hold: place.hold }) }),
			},
		};
	}
	// A resend of a written id, a held notice's included (senpi#7588), still answers its own place while it waits (senpi#7590).
	if (written) {
		const { queue_position, hold } = admission.position(id);
		return {
			ok: true,
			data: {
				kind: "already_admitted",
				turnId: String(admission.turnEpoch),
				queuePosition: queue_position,
				...(hold && { hold }),
			},
		};
	}
	const expected = command.expectedTurnId;
	if (expected !== undefined && !CANONICAL_TURN_ID.test(expected)) return answer("turn_conflict", admission.turnEpoch);
	const displayText = command.displayText ?? (origin === undefined ? undefined : command.text);
	try {
		const result = admission.admit(
			{
				delivery_id: id,
				text: command.text,
				deliverAs: command.deliverAs,
				...(command.sender === undefined ? {} : { sender: command.sender }),
				...(displayText === undefined ? {} : { display_text: displayText }),
				...(expected === undefined ? {} : { expected_turn_id: Number(expected) }),
				...(command.whenIdle === undefined ? {} : { whenIdle: command.whenIdle }),
			},
			{
				...(origin === undefined ? {} : { remoteOrigin: origin }),
				...(chain.chainCount === undefined ? {} : { chainCount: chain.chainCount }),
				turnMark: deliveryTurnMark(command, peer),
			},
		);
		// Nothing was written past the cap, so the sender keeps the delivery (senpi#7588); the admission decides it for every
		// entry point (senpi#7628), and the wire answers it as the refusal it has always been.
		if (result.kind === "held_deliveries_full")
			return {
				ok: false,
				refusal: {
					message: `${HELD_DELIVERIES_FULL}: the session already holds ${MAX_HELD_PEER_DELIVERIES} peer deliveries while paused; resume it first`,
					errorCode: HELD_DELIVERIES_FULL,
				},
			};
		const first = firstAnswer(result.kind, result.turn_epoch, digest, id);
		if (first !== undefined) noteDeliveryAdmitted(session, command.deliveryId, first);
		if (result.kind === "already_admitted")
			return {
				ok: true,
				data: {
					kind: "already_admitted",
					turnId: String(result.turn_epoch),
					...(result.queue_position !== undefined && { queuePosition: result.queue_position }),
					...(result.hold && { hold: result.hold }),
				},
			};
		return {
			ok: true,
			data: {
				kind: result.kind,
				turnId: String(result.turn_epoch),
				...(result.queue_position !== undefined && { queuePosition: result.queue_position }),
				...(result.hold && { hold: result.hold }),
				...(result.holds === undefined ? {} : { holds: [...result.holds] }),
				...(result.engine_turn_cap === undefined ? {} : { engineTurnCap: result.engine_turn_cap }),
			},
		};
	} catch (error) {
		if (!(error instanceof ExternalCustodyRefused)) throw error;
		return { ok: false, refusal: { message: error.message, errorCode: "delivery_not_persisted" } };
	}
}
