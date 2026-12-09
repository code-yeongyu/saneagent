import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { type ToolResultUserWord, userWordBlocks } from "../../../tool-result-user-words.ts";
import {
	type AskUserVariant,
	DEFAULT_ASK_USER_TIMEOUT_MS,
	type QuestionRequest,
	type QuestionResponse,
} from "./schema.ts";
import { TYPED_MESSAGE } from "./typed-message.ts";
import {
	INLINE_WORDS,
	readUserWordBlocks,
	resolveUserWordReferences,
	separatedWords,
	type WordPlacement,
} from "./user-words.ts";

export type CodexResultDetails = {
	resolvedBy?: QuestionResponse["resolvedBy"];
	answers: Record<string, { answers: string[] }>;
	comment?: string;
	unanswered: string[];
	status: QuestionResponse["status"];
	userWords?: ToolResultUserWord[];
};

export type ClaudeResultDetails = {
	resolvedBy?: QuestionResponse["resolvedBy"];
	questions: QuestionRequest["questions"];
	answers: Record<string, string>;
	freeText?: string;
	unanswered: string[];
	status: QuestionResponse["status"];
	userWords?: ToolResultUserWord[];
};

type Questions = QuestionRequest["questions"];
type Question = Questions[number];

function headerFor(id: string, questions: Questions): string {
	return questions.find((question) => question.id === id)?.header ?? id;
}

function questionTextFor(id: string, questions: Questions): string {
	return questions.find((question) => question.id === id)?.question ?? id;
}

function typedText(answer: { selected: string[]; text?: string }): string | undefined {
	if (answer.selected.length > 0) return undefined;
	const text = answer.text?.trim();
	return text === undefined || text.length === 0 ? undefined : text;
}

/** A typed text that repeats an offered label (clients that report picks as text) is not the user's own words. */
function answerBody(
	answer: { selected: string[]; text?: string } | undefined,
	header: string,
	words: WordPlacement = INLINE_WORDS,
	offered: Question["options"] = [],
): string | undefined {
	if (!answer) return undefined;
	if (answer.selected.length > 0) return answer.selected.join(", ");
	const text = typedText(answer);
	if (text === undefined) return undefined;
	return offered.some((option) => option.label === text) ? text : words.typed(header, text);
}

function answeredLines(response: QuestionResponse, questions: Questions, words: WordPlacement): string[] {
	const lines: string[] = [];
	const seen = new Set<string>();
	for (const question of questions) {
		const body = answerBody(response.answers[question.id], question.header, words, question.options);
		if (body !== undefined) {
			lines.push(`${question.header}: ${body}`);
			seen.add(question.id);
		}
	}
	for (const [id, answer] of Object.entries(response.answers)) {
		if (seen.has(id)) continue;
		const header = headerFor(id, questions);
		const body = answerBody(answer, header, words);
		if (body !== undefined) lines.push(`${header}: ${body}`);
	}
	return lines;
}

function unansweredLine(response: QuestionResponse, questions: Questions): string[] {
	const unanswered = response.unanswered.map((id) => headerFor(id, questions));
	return unanswered.length > 0 ? [`Unanswered: ${unanswered.join(", ")}`] : [];
}

const CANCELLED_BY_USER = "The user cancelled the question after answering part of it.";
const CANCELLED_AFTER_ANSWERS = "The question was cancelled after part of it was answered.";

/** Whether a line opens the partial answers of a cancelled question. */
export function isCancelledWithAnswersLine(line: string): boolean {
	return line === CANCELLED_BY_USER || line === CANCELLED_AFTER_ANSWERS;
}

/**
 * The one rule for a cancelled question's partial answers (sisyphuslabs/omo-desktop-app#4042): a cancel
 * the user chose, or a failing question UI, shows the model what was already answered. Every lifecycle
 * cancel (a turn abort, the session closing, ask-user disabled, a closed RPC connection) stays silent.
 */
export function showsPartialAnswers(response: QuestionResponse): boolean {
	if (response.status !== "cancelled") return false;
	if (response.cancelOrigin !== "user" && response.cancelOrigin !== "ui_failure") return false;
	return Object.values(response.answers).some((answer) => answerBody(answer, "") !== undefined);
}

function selectedBlock(prefix: string, selected: readonly string[]): string[] {
	return selected.length === 1 ? [`${prefix} ${selected[0]}`] : [prefix, ...selected];
}

const GATED_NO_ANSWER = "No answer: do not take the action it gates. Keep that action pending and end the turn.";

/**
 * A partial answer still gates the action on the unanswered question, so its closing line names
 * that question instead of contradicting the answers above it with "No answer:" (senpi#6283).
 */
const PARTIAL_GATED_NO_ANSWER =
	"The unanswered question still gates the action: do not take the action it gates until it is answered. Keep that action pending and end the turn.";

/** A required question gates an action, so every settlement without an answer refuses that action (senpi#2949). */
function formatGatedNoAnswer(
	response: QuestionResponse,
	questions: Questions,
	words: WordPlacement,
	cancellationReason?: string,
): string {
	const partial =
		(response.status === "answered" || response.status === "comment-submitted") && response.unanswered.length > 0;
	const comment = response.status === "comment-submitted" ? (response.comment?.trim() ?? "") : "";
	// Registered before the answered lines so the comment keeps its place ahead of them, exactly
	// as the non-gated comment-submitted branch renders it.
	const commentLine = comment.length > 0 ? `The user responded: ${words.comment(comment)}` : undefined;
	const selected = answeredLines(response, questions, words);
	// A comment-only reply still gates: a comment is not an answer to the gating question, so the
	// action stays pending until the question is actually answered. The reason line says so
	// accurately instead of claiming a partial answer (senpi#6283).
	const reason = partial
		? selected.length > 0
			? "The user answered only part of the question."
			: comment.length > 0
				? "The user left a comment without answering the question."
				: "The user did not answer the question."
		: (cancellationReason ??
			(response.status === "timed_out"
				? `The user did not answer within ${Math.round((response.autoResolvedAfterMs ?? DEFAULT_ASK_USER_TIMEOUT_MS) / 60_000)} minutes. (사용자가 답변을 안하고 timeout 으로 종료됨)`
				: response.status === "cancelled"
					? "The user dismissed the question."
					: response.status === "orphaned-after-restart"
						? "The pending question could not be resumed after a restart."
						: "This session has no user attached (subagent or headless)."));
	const lines = [reason];
	if (commentLine !== undefined) lines.push(commentLine);
	if (selected.length > 0) {
		// A partial answer's answered lines are real answers, not idle
		// selections, so they stand on their own; the unanswered questions
		// are named below and the gated action is refused (senpi#2966).
		if (partial) lines.push(...selected);
		else lines.push(...selectedBlock("Before going idle the user had selected (not an answer):", selected));
	}
	if (partial) lines.push(...unansweredLine(response, questions));
	lines.push(partial ? PARTIAL_GATED_NO_ANSWER : GATED_NO_ANSWER);
	return lines.join("\n");
}

/**
 * A required question cancelled with a reason (a UI failure): the reason stands in for the status line,
 * a draft the user typed is named and marked not an answer, and the action is refused (senpi#2949).
 */
export function formatGatedCancellation(
	reason: string,
	response: QuestionResponse,
	requestId: string,
	questions: Questions,
): string {
	return formatGatedNoAnswer(response, questions, separatedWords(requestId), reason);
}

function formatBody(response: QuestionResponse, questions: Questions, words: WordPlacement, required = false): string {
	// A required call with any unanswered question refuses the gated action,
	// even when it settled as answered/comment-submitted (senpi#2966). A typed
	// message answers the whole question (senpi#3774), so it is never gated.
	const typedAnswer = response.status === "comment-submitted" && response.resolvedBy === TYPED_MESSAGE;
	if (
		required &&
		!typedAnswer &&
		((response.status !== "answered" && response.status !== "comment-submitted") || response.unanswered.length > 0)
	) {
		return formatGatedNoAnswer(response, questions, words);
	}
	switch (response.status) {
		case "answered":
			return [...answeredLines(response, questions, words), ...unansweredLine(response, questions)].join("\n");
		case "comment-submitted": {
			const comment = response.comment?.trim() ?? "";
			// A typed message answers the whole question, so no part of it reads as unanswered.
			const typed = response.resolvedBy === TYPED_MESSAGE;
			const lines = [
				`${typed ? "The user answered with a message" : "The user responded"}: ${comment.length > 0 ? words.comment(comment) : ""}`,
				...answeredLines(response, questions, words),
				...(typed ? [] : unansweredLine(response, questions)),
			];
			return lines.join("\n");
		}
		case "timed_out": {
			const minutes = Math.round((response.autoResolvedAfterMs ?? DEFAULT_ASK_USER_TIMEOUT_MS) / 60_000);
			const lines = [
				`The user did not answer within ${minutes} minutes. (사용자가 답변을 안하고 timeout 으로 종료됨)`,
			];
			const selected = answeredLines(response, questions, words);
			if (selected.length > 0) {
				lines.push(
					...selectedBlock("Before going idle the user had selected:", selected),
					...unansweredLine(response, questions),
				);
			}
			lines.push("Continue the work to completion on your best judgment; do not ask this question again this turn.");
			return lines.join("\n");
		}
		case "cancelled": {
			if (!showsPartialAnswers(response)) return "The user dismissed the question.";
			// A UI failure names itself; only a cancel the user chose says the user cancelled.
			const reason = response.cancelOrigin === "ui_failure" ? response.comment?.trim() : undefined;
			return [
				...(reason ? [reason] : []),
				response.cancelOrigin === "user" ? CANCELLED_BY_USER : CANCELLED_AFTER_ANSWERS,
				...answeredLines(response, questions, words),
				...unansweredLine(response, questions),
			].join("\n");
		}
		case "orphaned-after-restart":
			return "The pending question could not be resumed after a restart; continue on best judgment.";
		case "unavailable":
			return "This session has no user attached (subagent or headless); decide on best judgment.";
	}
}

/** The answer as a person reads it, with the user's words inline (hooks, the transcript card). */
export function formatResultText(
	_variant: AskUserVariant,
	response: QuestionResponse,
	questions: Questions = [],
	required = false,
): string {
	return formatBody(response, questions, INLINE_WORDS, required);
}

/**
 * The answer as the model receives it: `text` holds only the structure and the options the model
 * offered; each of the user's own words is a `words` entry that `text` names by its label.
 */
export function formatModelAnswer(
	response: QuestionResponse,
	requestId: string,
	questions: Questions = [],
	required = false,
): { text: string; words: ToolResultUserWord[] } {
	const placement = separatedWords(requestId);
	return { text: formatBody(response, questions, placement, required), words: placement.words };
}

/**
 * The framed user message for a later answer: the `[Answer to question <id>]` frame with the
 * structure, then each of the user's words after its own label block. An answer with no typed
 * words stays the single framed string it always was.
 */
export function formatUserMessage(
	response: QuestionResponse,
	requestId: string,
	questions: Questions = [],
	required = false,
): string | TextContent[] {
	const answer = formatModelAnswer(response, requestId, questions, required);
	const frame = `[Answer to question ${requestId}]\n${answer.text}`;
	if (answer.words.length === 0) return frame;
	return [{ type: "text", text: frame }, ...userWordBlocks(answer.words)];
}

/** Display text of a framed answer whose words travel as labelled blocks; undefined otherwise. */
export function askUserAnswerDisplayText(content: string | (TextContent | ImageContent)[]): string | undefined {
	if (typeof content === "string") return undefined;
	const [first, ...rest] = content;
	if (first?.type !== "text" || rest.length === 0 || !parseAskUserAnswerFrame(first.text)) return undefined;
	const words = readUserWordBlocks(rest);
	return words ? resolveUserWordReferences(first.text, words) : undefined;
}

export interface AskUserAnswerFrame {
	readonly requestId: string;
	readonly body: string;
}

export function parseAskUserAnswerFrame(text: string): AskUserAnswerFrame | undefined {
	const match = /^\[Answer to question ([^\]\r\n]+)\]\r?\n([\s\S]*)$/.exec(text);
	return match ? { requestId: match[1], body: match[2] } : undefined;
}

function selectedAnswers(answer: { selected: string[]; text?: string }): string[] {
	if (answer.selected.length > 0) return answer.selected;
	const text = answer.text?.trim();
	return text === undefined || text.length === 0 ? [] : [text];
}

export function formatResultDetails(
	variant: AskUserVariant,
	response: QuestionResponse,
	requestId: string,
	questions: Questions = [],
	required = false,
): CodexResultDetails | ClaudeResultDetails {
	const { words } = formatModelAnswer(response, requestId, questions, required);
	if (variant === "codex") {
		const answers: CodexResultDetails["answers"] = {};
		for (const [id, answer] of Object.entries(response.answers)) {
			answers[id] = { answers: selectedAnswers(answer) };
		}
		const details: CodexResultDetails = {
			...(response.resolvedBy !== undefined ? { resolvedBy: response.resolvedBy } : {}),
			answers,
			unanswered: response.unanswered,
			status: response.status,
		};
		if (response.comment !== undefined) details.comment = response.comment;
		if (words.length > 0) details.userWords = words;
		return details;
	}
	const answers: Record<string, string> = {};
	for (const [id, answer] of Object.entries(response.answers)) {
		const body = answerBody(answer, headerFor(id, questions));
		if (body !== undefined) answers[questionTextFor(id, questions)] = body;
	}
	const details: ClaudeResultDetails = {
		...(response.resolvedBy !== undefined ? { resolvedBy: response.resolvedBy } : {}),
		questions,
		answers,
		unanswered: response.unanswered.map((id) => questionTextFor(id, questions)),
		status: response.status,
	};
	if (response.comment !== undefined) details.freeText = response.comment;
	if (words.length > 0) details.userWords = words;
	return details;
}
