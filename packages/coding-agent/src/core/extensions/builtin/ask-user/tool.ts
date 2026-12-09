import { releaseQuestionInput } from "../../../question-input.ts";
import type { ExtensionAPI, ExtensionContext, QuestionCancelOrigin, ToolDefinition } from "../../types.ts";
import {
	AskUserEscapeResidueError,
	type EscapeResidueRetry,
	escapeResidueNote,
	findEscapeResidue,
	refuseEscapeResidue,
} from "./escape-residue.ts";
import { TOOL_NAMES } from "./family.ts";
import {
	formatGatedCancellation,
	formatModelAnswer,
	formatResultDetails,
	formatUserMessage,
	showsPartialAnswers,
} from "./format.ts";
import {
	ASK_USER_ASKED_EVENT,
	ASK_USER_QUESTION_ENTRY,
	ASK_USER_SETTLEMENT_ENTRY,
	type AskUserAskedEvent,
	type AskUserQuestionEntry,
	emitAskUserClosed,
	emitAskUserNotification,
} from "./notify.ts";
import { emitQuestionBlocked, emitWake } from "./open-state.ts";
import { createPendingQuestion } from "./pending.ts";
import {
	getPendingQuestions,
	type QuestionDialogOptions,
	queueQuestionOutcome,
	registerPendingQuestion,
} from "./registry.ts";
import { renderCall, renderResult } from "./render.ts";
import {
	AskUserSchemaError,
	type AskUserVariant,
	CLAUDE_PARAMS,
	CODEX_PARAMS,
	type QuestionRequest,
	type QuestionResponse,
	toCanonical,
} from "./schema.ts";
import { IMAGE_ONLY_ANSWER, QuestionAnsweredByMessage, TYPED_MESSAGE, typedMessageImages } from "./typed-message.ts";

export interface AskUserState {
	timedOut: boolean;
	unavailable: boolean;
	/** One refusal per turn of residue calls; the re-calls in a later turn open as written (oh-my-openagent#12797). */
	escapeResidue: EscapeResidueRetry;
}
const REASK = "The user did not answer the previous question this turn; continue without asking again.";
const REASK_REQUIRED =
	"The user did not answer the previous question this turn, so this one gets no answer either. No answer: do not take the action it gates. Keep that action pending and end the turn.";
function result(
	variant: AskUserVariant,
	response: QuestionResponse,
	request: QuestionRequest,
	text?: string,
): Awaited<ReturnType<ToolDefinition["execute"]>> {
	return {
		content: [
			{
				type: "text",
				text:
					text ??
					formatModelAnswer(response, request.requestId, request.questions, request.required === true).text,
			},
			...(typedMessageImages.get(response) ?? []),
		],
		details: formatResultDetails(variant, response, request.requestId, request.questions, request.required === true),
	};
}
/**
 * Deliver a settled async answer as one framed user message. The extension owns
 * this so every surface (interactive TUI, RPC) only has to RESOLVE
 * the question; a surface that delivered on its own would send it twice. It
 * steers into a running turn and follows up when idle - a follow-up always
 * triggers a turn, which is what wakes the model after a timeout. A cancelled
 * question stays silent unless `showsPartialAnswers` holds: the user chose the
 * cancel (or its UI failed) after answering part of it, and those answers go out.
 */
export function deliverAnswer(
	pi: Pick<ExtensionAPI, "sendUserMessage" | "events">,
	ctx: ExtensionContext,
	request: QuestionRequest,
	response: QuestionResponse,
	variant: "codex" | "claude",
): void {
	if (response.status === "cancelled" && !showsPartialAnswers(response)) return;
	const content = formatUserMessage(response, request.requestId, request.questions, request.required === true);
	// The agent asked for this answer: it goes ahead of anything the user queued meanwhile (senpi#3785).
	const options = { deliverAs: ctx.isIdle() ? ("followUp" as const) : ("steer" as const), ahead: true };
	if (response.status === "answered" || response.status === "comment-submitted") releaseQuestionInput(ctx);
	pi.sendUserMessage(content, options);
	if (response.status === "cancelled") return;
	void emitAskUserNotification(pi, ctx, request, response, variant);
}
export function startQuestion(
	initialPi: Pick<ExtensionAPI, "sendUserMessage" | "events" | "appendEntry">,
	initialCtx: ExtensionContext,
	request: QuestionRequest,
	signal: AbortSignal | undefined,
	initialState: AskUserState,
	variant: "codex" | "claude",
	{ resuming = false }: { resuming?: boolean } = {},
) {
	let pi = initialPi;
	let ctx = initialCtx;
	let state = initialState;
	let notify = ctx.ui.notify.bind(ctx.ui);
	const question = ctx.ui.question;
	if (!question && !resuming) throw new Error("Question UI is unavailable");
	const sessionId = ctx.sessionManager.getSessionId();
	const existing = getPendingQuestions(sessionId).find((entry) => entry.request.requestId === request.requestId);
	if (existing) return existing.completion;
	const orphaned = (): QuestionResponse => ({
		status: "orphaned-after-restart",
		answers: {},
		unanswered: request.questions.map((question) => question.id),
	});
	let controller = new AbortController();
	let attached = true;
	let ownerBound = true;
	let generation = 0;
	const completion = Promise.withResolvers<QuestionResponse>();
	let settled = false;
	let unregister = () => {};
	const publish = (
		ownerPi: Pick<ExtensionAPI, "sendUserMessage" | "events" | "appendEntry">,
		ownerCtx: ExtensionContext,
		response: QuestionResponse,
	) => {
		emitAskUserClosed(ownerPi, request.requestId, response);
		if (!request.waitForAnswer)
			ownerPi.appendEntry(ASK_USER_SETTLEMENT_ENTRY, {
				requestId: request.requestId,
				status: response.status,
			});
		if (!request.waitForAnswer || resuming) deliverAnswer(ownerPi, ownerCtx, request, response, variant);
	};
	const finish = (response: QuestionResponse) => {
		if (settled) return;
		settled = true;
		if (response.status === "timed_out") state.timedOut = true;
		unregister();
		signal?.removeEventListener("abort", abort);
		if (!request.waitForAnswer) emitWake(pi, sessionId);
		pi.events.emit("herdr:blocked", { active: false, id: request.requestId });
		if (ownerBound) publish(pi, ctx, response);
		else {
			// The old API is invalid after reload. End the request at its deadline,
			// notify the still-live UI, and deliver through the next bound runner.
			queueQuestionOutcome(sessionId, (nextPi, nextCtx) => publish(nextPi, nextCtx, response));
			if (response.status !== "cancelled")
				notify(
					`Question ${request.requestId} ended (${response.status}) while reload was incomplete. Its outcome will reach the model when the session starts again.`,
					"error",
				);
		}
		completion.resolve(response);
		// This extension owns the authoritative idle timer (pending.ts), so a UI
		// bridge that is still waiting learns the outcome only from this abort.
		// Carry the resolved status as the abort reason: a bare abort reads as a
		// dismissal, and the RPC bridge would broadcast a timeout as "cancelled".
		// A typed message answered without the UI, so the UI gets the whole response.
		const abortReason: QuestionResponse["status"] | QuestionAnsweredByMessage =
			response.resolvedBy === TYPED_MESSAGE ? new QuestionAnsweredByMessage(response) : response.status;
		controller.abort(abortReason);
	};
	const pending = createPendingQuestion({
		request,
		now: Date.now,
		idleTimeoutMs: request.timeoutMs,
		onTimeout: finish,
	});
	const cancel = (origin: QuestionCancelOrigin, message?: string, reportDetachedLoss = false) => {
		const lost = !attached && reportDetachedLoss;
		const response = pending.cancel(lost ? "orphaned-after-restart" : "cancelled");
		finish({
			...response,
			...(message ? { comment: message } : {}),
			...(response.status === "cancelled" ? { cancelOrigin: origin } : {}),
		});
		if (lost) notify(message ?? "The pending question could not be restored.", "error");
	};
	const abort = () => cancel("turn_abort");
	unregister = registerPendingQuestion(sessionId, {
		request,
		pending,
		completion: completion.promise,
		cancel,
		detach() {
			if (!attached || settled) return;
			attached = false;
			ownerBound = false;
			generation++;
			controller.abort("reload");
		},
		rebind(nextPi, nextCtx, nextState) {
			pi = nextPi;
			ctx = nextCtx;
			state = nextState;
			notify = ctx.ui.notify.bind(ctx.ui);
			ownerBound = true;
		},
		reattach() {
			if (attached || settled) return;
			attached = true;
			controller = new AbortController();
			// A reload gives listeners a fresh bus view: re-publish what this question holds open (senpi#1146).
			if (!request.waitForAnswer) emitWake(pi, sessionId);
			emitQuestionBlocked(pi, request);
			attach();
		},
		answerWithMessage(text, images) {
			if (settled || !request.waitForAnswer) return false;
			const comment = text.trim() || (images?.length ? IMAGE_ONLY_ANSWER : "");
			if (!comment) return false;
			const response = pending.submit(draft.answers, comment, TYPED_MESSAGE);
			if (response === false || response.resolvedBy !== TYPED_MESSAGE) return false;
			if (images?.length) typedMessageImages.set(response, images);
			finish(response);
			return true;
		},
	});
	pi.appendEntry<AskUserQuestionEntry>(ASK_USER_QUESTION_ENTRY, {
		requestId: request.requestId,
		headers: request.questions.map((question) => question.header),
	});
	if (!request.waitForAnswer) emitWake(pi, sessionId);
	pi.events.emit(ASK_USER_ASKED_EVENT, { ctx, request, variant } satisfies AskUserAskedEvent);
	emitQuestionBlocked(pi, request);
	signal?.addEventListener("abort", abort, { once: true });
	let draft: { answers: QuestionResponse["answers"]; comment?: string } = { answers: {} };
	const opts: QuestionDialogOptions = {
		timeout: request.timeoutMs,
		signal: controller.signal,
		// A resumed question delivers its answer as a user message (deliverAnswer), like an async one.
		deliver: request.waitForAnswer && !resuming ? "tool-result" : "user-message",
		hardDeadlineAtMs: Date.now() + 7_200_000,
		getDeadlineAtMs: () => pending.deadlineAtMs,
		onProgress: (progress) => {
			draft = { ...draft, ...progress, answers: progress.answers ?? draft.answers };
			pending.touch(draft);
			if (!request.waitForAnswer) emitWake(pi, sessionId);
		},
	};
	const accept = (response: QuestionResponse) => {
		if (settled) return;
		if (response.status === "cancelled") {
			// Another client's cancel through a terminal's control endpoint carries no answers: it keeps the
			// draft the UI reported as progress instead of wiping it. A cancel that carries answers updates it.
			// This holds for every cancel without answers, lifecycle ones included; `showsPartialAnswers` alone
			// decides whether the kept draft reaches the model, so a lifecycle cancel stays silent.
			if (Object.keys(response.answers).length > 0 || response.comment !== undefined)
				pending.touch({ answers: response.answers, comment: response.comment });
			const cancelled = pending.cancel("cancelled");
			finish(
				response.cancelOrigin !== undefined ? { ...cancelled, cancelOrigin: response.cancelOrigin } : cancelled,
			);
			return;
		}
		pending.touch({ answers: response.answers, comment: response.comment });
		if (response.status === "timed_out") {
			finish(response);
			pending.timeout();
			return;
		}
		if (response.status === "answered" || response.status === "comment-submitted") {
			// The UI owns partial submission validation; retain its response verbatim.
			pending.submit(response.answers, response.comment, response.resolvedBy);
			if (pending.state === "pending") pending.cancel();
		} else pending.cancel(response.status);
		finish(response);
	};
	const fail = (error: unknown) => {
		if (settled) return;
		const message = `Question UI failed: ${error instanceof Error ? error.message : String(error)}`;
		if (resuming || generation > 0) {
			accept({ ...orphaned(), comment: message });
			ctx.ui.notify(message, "error");
			return;
		}
		cancel("ui_failure", message);
		ctx.ui.notify(message, "error");
	};
	const attach = () => {
		const currentGeneration = generation;
		const currentQuestion = ctx.ui.question;
		if (!currentQuestion) {
			accept(orphaned());
			if (generation > 0)
				ctx.ui.notify("The pending question could not be restored: question UI is unavailable.", "error");
			return;
		}
		try {
			currentQuestion
				.call(ctx.ui, request, {
					...opts,
					signal: controller.signal,
					// The first attachment owns the whole budget; a re-attachment inherits what the
					// authoritative idle timer has left, so a reload cannot hand the question a fresh one.
					timeout: currentGeneration === 0 ? request.timeoutMs : pending.remainingMs(Date.now()),
					initialDraft: draft,
					onProgress: (progress) => {
						if (attached && generation === currentGeneration) opts.onProgress(progress);
					},
				})
				.then(
					(response) => {
						if (attached && generation === currentGeneration) accept(response);
					},
					(error: unknown) => {
						if (attached && generation === currentGeneration) fail(error);
					},
				);
		} catch (error: unknown) {
			fail(error);
		}
	};
	if (signal?.aborted) abort();
	else attach();
	return completion.promise;
}
export function createAskUserTool(variant: AskUserVariant, pi: ExtensionAPI, state: AskUserState): ToolDefinition {
	const flag = variant === "codex" ? "wait_for_answer" : "waitForAnswer";
	const opener =
		variant === "codex"
			? "Request user input for one to three short questions."
			: "Ask the user one to four concise questions.";
	return {
		name: TOOL_NAMES[variant],
		runs: "brain",
		workspaceEffect: "read",
		label: "Ask user",
		exposure: "direct",
		allowLazyActivation: false,
		parameters: variant === "codex" ? CODEX_PARAMS : CLAUDE_PARAMS,
		promptSnippet: "Ask a material question, explicitly choosing whether to wait or receive the answer later.",
		description: `${opener} Set ${flag} true to pause here until the user answers (the answer returns as this tool's result, or a timeout result after 30 idle minutes by default, where any user activity on the question restarts the idle clock, up to a 2-hour cap); set ${flag} false to keep working while the question stays open (the answer arrives later as a user message). Use it only when the answer materially changes the work; if it returns no answers, continue with best judgment instead of asking again, unless you set required true because the answer decides whether you take an action: then no answer means do not take it. Never use it for permission requests; ask those directly in your message. When the user's instructions (in the conversation or their instruction files) say not to ask, or not to ask with choices, do not call it: take the safe default, keep working, and say what you chose. Unavailable to subagents.${variant === "claude" ? " Users will always be able to type a free-text answer or one comment covering everything; do not add an Other option." : ""} Call this tool directly, never from inside an eval cell (a cell that waits on the user would hold the kernel).`,
		prepareArguments(args) {
			toCanonical(variant, args);
			return args;
		},
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			let request: QuestionRequest;
			try {
				request = toCanonical(variant, params, {
					requestId: toolCallId,
					timeoutMs: (ctx.getAskUserSettings?.().timeoutMinutes ?? 30) * 60_000,
				});
			} catch (error: unknown) {
				if (!(error instanceof AskUserSchemaError)) throw error;
				emitAskUserClosed(pi, toolCallId, { status: "unavailable" });
				return { content: [{ type: "text", text: error.message }], details: { status: "unavailable" } };
			}
			const unavailable: QuestionResponse = {
				status: "unavailable",
				answers: {},
				unanswered: request.questions.map((q) => q.id),
			};
			if (state.timedOut) {
				emitAskUserClosed(pi, request.requestId, unavailable);
				return result(variant, unavailable, request, request.required === true ? REASK_REQUIRED : REASK);
			}
			if (
				state.unavailable ||
				ctx.getAskUserSettings?.().enabled === false ||
				pi.getFlag("no-ask-user") === true ||
				ctx.mode === "print" ||
				ctx.mode === "json" ||
				!ctx.ui.question
			) {
				state.unavailable = true;
				pi.setActiveTools(pi.getActiveTools().filter((name) => !Object.values(TOOL_NAMES).includes(name)));
				emitAskUserClosed(pi, request.requestId, unavailable);
				return result(variant, unavailable, request);
			}
			const residue = findEscapeResidue(request.questions);
			if (refuseEscapeResidue(state.escapeResidue, residue.length > 0)) {
				emitAskUserClosed(pi, request.requestId, unavailable);
				throw new AskUserEscapeResidueError(residue);
			}
			if (residue.length > 0) ctx.ui.notify(escapeResidueNote(residue), "warning");
			const completion = startQuestion(pi, ctx, request, signal, state, variant);
			if (!request.waitForAnswer)
				return {
					content: [{ type: "text", text: "Question accepted; the answer will arrive as a user message." }],
					details: { accepted: true, requestId: request.requestId, status: "pending" },
				};
			const response = await completion;
			if (response.status !== "cancelled") {
				void emitAskUserNotification(pi, ctx, request, response, variant);
			}
			return result(
				variant,
				response,
				request,
				response.status === "cancelled" && response.comment
					? request.required === true
						? formatGatedCancellation(response.comment, response, request.requestId, request.questions)
						: showsPartialAnswers(response)
							? undefined
							: response.comment
					: undefined,
			);
		},
		renderCall,
		renderResult,
	};
}
