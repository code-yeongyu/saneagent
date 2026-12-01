/**
 * One admission id space per session (senpi#7479): a prompt's `clientMessageId` and a delivery's `deliveryId` are the
 * same id `X`, whichever command carries it and whichever connection it arrives on. The book is keyed by the session
 * and the raw `X`; the device a delivery came from stays recorded on its entry and is no longer part of the key. Class
 * separation (an owner's id against a connector's) is the sender's: it derives distinct ids, and the engine does not
 * assert a class of its own.
 *
 * The second arrival of `X` with the same message is a duplicate, answered as the first admission in the asking
 * command's vocabulary; a different message under `X` is the typed conflict. "The same message" is its text plus its
 * images, compared by digest. A duplicate or a conflict answers the outcome and the id only: never the first message,
 * its sender or the device it came from.
 *
 * Prompts are remembered for the life of the session file through their admission records. A written delivery is
 * remembered through its transcript entry; one admitted in this process through the note the RPC layer keeps here,
 * which answers only while the engine still holds the delivery (pending or emitted). A delivery the engine let go of
 * unwritten (a clear, an interrupt) drops its note, and its redelivery is admitted fresh.
 */
import { createHash } from "node:crypto";
import type { AgentSession } from "../../core/agent-session.ts";
import {
	isSessionControlDeliveryDetails,
	SESSION_CONTROL_DELIVERY_TYPE,
} from "../../core/extensions/session-control-types.ts";
import { heldNoticePeerDeliveries } from "../../core/engine-turn-hold-notices.ts";
import type { HistoryReducer } from "../../core/session-history-reduce.ts";
import { CLIENT_ADMISSION_ENTRY, clientAdmissionRecordSchema } from "./client-admission-record.ts";

type DigestImage = { readonly type: string; readonly data: string; readonly mimeType: string };

/** The digest two admissions under one id are compared by: the message text and its images. */
export function messageDigest(text: string, images?: readonly DigestImage[]): string {
	const payload = { text, images: images?.map(({ type, data, mimeType }) => ({ type, data, mimeType })) ?? [] };
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export interface DeliveryAdmission {
	readonly digest: string;
	readonly disposition: "started" | "queued";
	readonly turnId?: string;
	/** The engine's own id for the delivery (its ledger key), which its queue place is read under. */
	readonly ledgerId: string;
	/** Known only from the transcript (a reopened session): the turn it ran in is not recorded there. */
	readonly written?: true;
}

/** The raw id a delivery's ledger key carries: `rpc:local/X` and `device:<id>/X` are both `X`; any other key is itself. */
function rawDeliveryId(ledgerId: string): string {
	if (ledgerId.startsWith("rpc:local/")) return ledgerId.slice("rpc:local/".length);
	const device = /^device:[^/]*\//.exec(ledgerId);
	return device === null ? ledgerId : ledgerId.slice(device[0].length);
}

/** The admission a written delivery's message answers with, when it carries the delivery's text. */
function writtenAdmission(
	ledgerId: string,
	message: unknown,
	disposition: DeliveryAdmission["disposition"],
): DeliveryAdmission | undefined {
	if (typeof message !== "object" || message === null || !("content" in message)) return undefined;
	if (typeof message.content !== "string") return undefined;
	return { digest: messageDigest(message.content), disposition, ledgerId, written: true };
}

/**
 * Every delivery the transcript holds, by raw id: what answers for the in-process book after a restart. A delivery held
 * while paused is written only as its held notice (senpi#7588) and stays queued until a turn writes its own entry.
 */
const writtenDeliveries: HistoryReducer<Map<string, DeliveryAdmission>> = {
	initial: () => new Map(),
	add: (book, entry) => {
		if (entry.type === "custom" && entry.customType === "session-notice") {
			for (const { deliveryId, message } of heldNoticePeerDeliveries(entry.data)) {
				const id = rawDeliveryId(deliveryId);
				const admission = book.has(id) ? undefined : writtenAdmission(deliveryId, message, "queued");
				if (admission !== undefined) book.set(id, admission);
			}
		} else if (
			entry.type === "custom_message" &&
			entry.customType === SESSION_CONTROL_DELIVERY_TYPE &&
			isSessionControlDeliveryDetails(entry.details)
		) {
			const id = rawDeliveryId(entry.details.delivery_id);
			if (book.get(id)?.disposition !== "started") {
				const admission = writtenAdmission(entry.details.delivery_id, entry, "started");
				if (admission !== undefined) book.set(id, admission);
			}
		}
		return book;
	},
};

/** A prompt the transcript records under a client's id: what it is compared by, and the turn it ran in. */
export interface WrittenPrompt {
	readonly messageDigest?: string;
	readonly turnId?: string;
}

/**
 * The prompts the transcript records, by client id, newest record first: what answers for a prompt when no ledger of
 * this process holds it (a session no RPC connection bound, or one whose ledger is still loading).
 */
function writtenPromptsFor(durableSessionId: string): HistoryReducer<Map<string, WrittenPrompt>> {
	return {
		initial: () => new Map(),
		add: (book, entry) => {
			if (entry.type !== "custom" || entry.customType !== CLIENT_ADMISSION_ENTRY) return book;
			const parsed = clientAdmissionRecordSchema.safeParse(entry.data);
			if (!parsed.success || parsed.data.durableSessionId !== durableSessionId || parsed.data.hostMinted === true)
				return book;
			const { clientMessageId, messageDigest, turnId } = parsed.data;
			book.set(clientMessageId, {
				...(messageDigest === undefined ? {} : { messageDigest }),
				...(turnId === undefined ? {} : { turnId }),
			});
			return book;
		},
	};
}

export function writtenPromptsOf(
	session: Pick<AgentSession, "sessionManager">,
): Promise<ReadonlyMap<string, WrittenPrompt>> {
	return session.sessionManager.reduceHistory(writtenPromptsFor(session.sessionManager.getSessionId()));
}

type BookSession = Pick<AgentSession, "sessionManager" | "externalAdmission">;

/** Deliveries admitted in this process and not necessarily written yet, per session object and durable session id. */
const admittedHere = new WeakMap<object, { durableSessionId: string; deliveries: Map<string, DeliveryAdmission> }>();

function hereFor(session: BookSession): Map<string, DeliveryAdmission> {
	const durableSessionId = session.sessionManager.getSessionId();
	const current = admittedHere.get(session);
	if (current?.durableSessionId === durableSessionId) return current.deliveries;
	const deliveries = new Map<string, DeliveryAdmission>();
	admittedHere.set(session, { durableSessionId, deliveries });
	return deliveries;
}

/**
 * The deliveries the transcript holds, by raw id. Read it before the checks it feeds, so they and the admission that
 * follows them stay one synchronous step.
 */
export function writtenDeliveriesOf(session: BookSession): Promise<ReadonlyMap<string, DeliveryAdmission>> {
	return session.sessionManager.reduceHistory(writtenDeliveries);
}

/** The delivery admitted under `id`: noted in this process while the engine holds it, else from the transcript. */
export function deliveryUnder(
	session: BookSession,
	id: string,
	written: ReadonlyMap<string, DeliveryAdmission>,
): DeliveryAdmission | undefined {
	const here = hereFor(session);
	const noted = here.get(id);
	if (noted !== undefined) {
		if (session.externalAdmission.holdsDelivery(noted.ledgerId)) return noted;
		here.delete(id);
	}
	return written.get(id);
}

export function noteDeliveryAdmitted(session: BookSession, id: string, admission: DeliveryAdmission): void {
	const here = hereFor(session);
	if (!here.has(id)) here.set(id, admission);
}
