import type { QuestionRequest, QuestionResponse } from "../../core/extensions/types.ts";
import type { RpcRemoteOrigin } from "./remote-origin.ts";
import type { RpcExtensionUIResponse } from "./rpc-types.ts";
import type { UiAnswerLedger } from "./ui-answer-ledger.ts";

/** Only a named grant-selection request takes the worker's grant-dialog routing path. */
export function isGrantSelectRequest(record: object): record is object & { id: string } {
	return (
		"type" in record &&
		record.type === "extension_ui_request" &&
		"method" in record &&
		record.method === "select" &&
		"grantSelect" in record &&
		record.grantSelect === true &&
		"id" in record &&
		typeof record.id === "string"
	);
}

/**
 * An `extension_ui_response` carries two ids: `id`, the frame's own correlation id that its reply
 * echoes, and `uiRequestId`, the extension UI request it answers. The short form every older client
 * sends has no `uiRequestId`; its `id` names both. Hosts and terminal control endpoints read it here.
 */
export function answeredUiRequestId(frame: {
	readonly id?: unknown;
	readonly uiRequestId?: unknown;
}): string | undefined {
	if (typeof frame.uiRequestId === "string") return frame.uiRequestId;
	return typeof frame.id === "string" ? frame.id : undefined;
}

/**
 * How a `question` answer settles, identically on a host and a terminal control endpoint: it reads
 * `answers` and `comment` (a `value` or `confirmed` beside them belongs to the other dialogs and is
 * ignored). A non-blank comment settles it `comment-submitted`, the status that carries the comment
 * to the model; otherwise any answer settles it `answered`; neither leaves it unsettled
 * (`question_incomplete`).
 */
export function settledQuestionStatus(
	answers: QuestionResponse["answers"],
	comment: string | undefined,
): "answered" | "comment-submitted" | undefined {
	if (comment?.trim()) return "comment-submitted";
	return Object.keys(answers).length > 0 ? "answered" : undefined;
}

/** The questions an answer leaves without a selection or text, reported back to the model. */
export function unansweredQuestionIds(
	questions: QuestionRequest["questions"],
	answers: QuestionResponse["answers"],
): string[] {
	return questions
		.filter((question) => !answers[question.id]?.selected.length && !answers[question.id]?.text?.trim())
		.map((question) => question.id);
}

export type ExtensionUiResponseReply = {
	readonly id: string;
	readonly type: "response";
	readonly command: "extension_ui_response";
	/** The answer's outcome for its request; absent when a malformed answer was refused before settling anything. */
	readonly disposition?: "applied" | "replay" | "already_answered" | "unknown";
} & ({ readonly success: true } | { readonly success: false; readonly error: string });

type QuestionAnswers = {
	respond(
		response: RpcExtensionUIResponse,
		beforeAnswer?: () => void,
		answeredBy?: RpcRemoteOrigin,
	): boolean | "question_incomplete" | "question_already_resolved";
};
type DialogAnswers = {
	resolve(response: RpcExtensionUIResponse, beforeAnswer?: () => void, answeredBy?: RpcRemoteOrigin): boolean;
};

/**
 * Settles one response on a host connection and returns its reply, keyed by the frame `id`.
 * `undefined` only on an unrouted (single-session stdio) connection for an unnamed response no
 * request here matches: that connection has always ignored such a response, and still does. A named
 * response (`answerId`) asks for a receipt, so every connection answers it.
 */
export function settleExtensionUiResponse(
	response: RpcExtensionUIResponse,
	targets: {
		readonly questions: QuestionAnswers;
		readonly dialogs: DialogAnswers;
		readonly routed: boolean;
		readonly ledger?: UiAnswerLedger;
		readonly beforeAnswer?: () => void;
		/** The answering connection's declared origin; carried on the settle it causes (senpi#5638). */
		readonly answeredBy?: RpcRemoteOrigin;
	},
): ExtensionUiResponseReply | undefined {
	if (
		response.answerId !== undefined &&
		(typeof response.answerId !== "string" || response.answerId.length < 1 || response.answerId.length > 256)
	)
		return refusedExtensionUiResponse(response.id, "invalid_answer_id");
	const requestId = answeredUiRequestId(response) ?? response.id;
	const receipt = response.answerId === undefined ? undefined : targets.ledger?.lookup(requestId, response.answerId);
	if (receipt === "replay") return { ...reply(response.id), success: true, disposition: "replay" };
	if (receipt === "already_answered")
		return { ...reply(response.id), success: false, error: "already_answered", disposition: receipt };
	const answer = requestId === response.id ? response : { ...response, id: requestId };
	const question = targets.questions.respond(answer, targets.beforeAnswer, targets.answeredBy);
	if (typeof question === "string")
		return refusedExtensionUiResponse(
			response.id,
			response.answerId !== undefined && question === "question_already_resolved"
				? "unknown_extension_ui_request"
				: question,
		);
	if (question || targets.dialogs.resolve(answer, targets.beforeAnswer, targets.answeredBy)) {
		targets.ledger?.record(requestId, response.answerId);
		return { ...reply(response.id), success: true, disposition: "applied" };
	}
	// A routed binding only answers requests from its own session. An unmatched response is a
	// protocol error for its sender, never a cross-session match.
	return targets.routed || response.answerId !== undefined
		? refusedExtensionUiResponse(response.id, "unknown_extension_ui_request")
		: undefined;
}

function reply(id: string) {
	return { id, type: "response", command: "extension_ui_response" } as const;
}

/** The one correlated reply to an `extension_ui_progress` record, keyed by its `id` (senpi#5761). */
export type ExtensionUiProgressReply = {
	readonly id: string;
	readonly type: "response";
	readonly command: "extension_ui_progress";
} & ({ readonly success: true } | { readonly success: false; readonly error: string });

export function extensionUiProgressReply(
	id: string,
	outcome: "applied" | "question_already_resolved" | "unknown_extension_ui_request",
): ExtensionUiProgressReply {
	const head = { id, type: "response", command: "extension_ui_progress" } as const;
	return outcome === "applied" ? { ...head, success: true } : { ...head, success: false, error: outcome };
}

export function refusedExtensionUiResponse(id: string, error: string): ExtensionUiResponseReply {
	const disposition =
		error === "question_already_resolved"
			? "already_answered"
			: error === "unknown_extension_ui_request"
				? "unknown"
				: undefined;
	return { ...reply(id), success: false, error, ...(disposition === undefined ? {} : { disposition }) };
}
