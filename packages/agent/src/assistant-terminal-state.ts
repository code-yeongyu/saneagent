import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type CursorExecResolvedCarrier,
	isClassifierRefusal,
	isCursorExecResolved,
	readProviderDiagnostic,
	sanitizeProviderErrorMessage,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { isOAuthRefreshUnavailableError } from "@earendil-works/pi-ai/utils/oauth-refresh-error";
import { OAUTH_REFRESH_UNAVAILABLE_DIAGNOSTIC } from "@earendil-works/pi-ai/utils/retry";
import type { AgentLoopConfig } from "./types.ts";

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

type TerminalAssistantMessageEvent = Extract<AssistantMessageEvent, { type: "done" | "error" }>;

/**
 * The reason a session passes when its compaction stops the running turn to rebuild the context. The terminal message
 * carries `abortSource: "compaction"` and this neutral text; it claims no resume, which only an admitted continuation
 * shows (senpi#4172).
 */
export class CompactionAbortError extends Error {
	constructor() {
		super("Paused to compact the conversation");
		this.name = "CompactionAbortError";
	}
}

/** The `abortSource` an abort reason owns: the provider retry watchdog, or the session's compaction. */
export function ownedAbortSource(error: unknown): { abortSource: "provider" | "compaction" } | Record<string, never> {
	if (error instanceof ProviderRetryWatchdogAbortError) return { abortSource: "provider" };
	if (error instanceof CompactionAbortError) return { abortSource: "compaction" };
	return {};
}

export class ProviderRetryWatchdogAbortError extends Error {
	readonly providerCause: string;

	constructor(providerCause: string) {
		super(providerCause);
		this.providerCause = providerCause;
		this.name = "ProviderRetryWatchdogAbortError";
	}
}

/**
 * Marks a terminal message whose `toolUse` stop reason was demoted because the provider sent no
 * tool call. Demotion rewrites the stop reason, so this diagnostic is the only surviving evidence
 * that the turn was malformed rather than a clean stop; downstream recovery keys on it.
 */
export const EMPTY_TOOL_USE_DEMOTION_DIAGNOSTIC = "empty_tool_use_terminal_state";

export function demoteToolUseWithoutToolCalls(message: AssistantMessage): AssistantMessage {
	// Count raw blocks: cursor-resolved calls are legitimate completed tool calls and must not be demoted.
	if (message.stopReason !== "toolUse" || message.content.some((block) => block.type === "toolCall")) return message;
	return {
		...message,
		stopReason: "stop",
		diagnostics: [
			...(message.diagnostics ?? []),
			{ type: EMPTY_TOOL_USE_DEMOTION_DIAGNOSTIC, timestamp: Date.now(), details: {} },
		],
	};
}

export function promoteStopWithPendingToolCalls(message: AssistantMessage): AssistantMessage {
	if (message.stopReason !== "stop") return message;
	if (!message.content.some((block) => block.type === "toolCall")) return message;
	return { ...message, stopReason: "toolUse" };
}

/** The stop reason the loop acts on; applied before `message_end` so every consumer sees the same object. */
export function settleStopReason(message: AssistantMessage): AssistantMessage {
	return demoteToolUseWithoutToolCalls(promoteStopWithPendingToolCalls(message));
}

export function shouldTerminateAssistantTurn(message: AssistantMessage): boolean {
	return message.stopReason === "error" || message.stopReason === "aborted" || isClassifierRefusal(message);
}

export function isStreamIdleTimeoutError(error: unknown): boolean {
	return error instanceof Error && error.name === "StreamIdleTimeoutError";
}

/**
 * After tools already finished (Cursor exec-resolved or buffered results),
 * a silent provider is a finished turn, not a failed one.
 */
export function shouldFinalizeIdleAsStop(
	partialMessage: AssistantMessage | null,
	providerToolResults: readonly ToolResultMessage[],
): boolean {
	if (!partialMessage) return false;
	const toolCalls = partialMessage.content.filter((block) => block.type === "toolCall");
	if (toolCalls.length === 0) return false;
	if (providerToolResults.length > 0) return true;
	return toolCalls.every((block) => isCursorExecResolved(block as CursorExecResolvedCarrier));
}

export function createTerminalFailureAssistantMessage(
	model: AgentLoopConfig["model"],
	reason: Extract<AssistantMessage["stopReason"], "aborted" | "error">,
	error: unknown,
	partialMessage: AssistantMessage | null,
): AssistantMessage {
	const errorMessage = error instanceof Error ? error.message : String(error);
	const providerDiagnostic = reason === "error" ? readProviderDiagnostic(error) : undefined;
	const message: AssistantMessage = {
		role: "assistant",
		content: partialMessage?.content ?? [{ type: "text", text: "" }],
		api: partialMessage?.api ?? model.api,
		provider: partialMessage?.provider ?? model.provider,
		model: partialMessage?.model ?? model.id,
		responseModel: partialMessage?.responseModel,
		responseId: partialMessage?.responseId,
		diagnostics:
			reason === "error" && isOAuthRefreshUnavailableError(error)
				? [
						...(partialMessage?.diagnostics ?? []),
						{
							type: OAUTH_REFRESH_UNAVAILABLE_DIAGNOSTIC,
							timestamp: Date.now(),
							details: { provider: model.provider },
						},
					]
				: partialMessage?.diagnostics,
		usage: partialMessage?.usage ?? EMPTY_USAGE,
		stopReason: reason,
		errorMessage: errorMessage || (reason === "aborted" ? "Request was aborted" : "Error"),
		...(providerDiagnostic === undefined ? {} : { providerDiagnostic }),
		...ownedAbortSource(error),
		timestamp: partialMessage?.timestamp ?? Date.now(),
	};
	// A thrown provider error never passed the stream boundary: classify and redact it the same way (senpi#4282).
	sanitizeProviderErrorMessage(message);
	return message;
}

export function normalizeTerminalAssistantMessage(
	message: AssistantMessage,
	event: TerminalAssistantMessageEvent,
): AssistantMessage {
	if (event.type === "done") return message;
	const errorMessage = message.errorMessage ?? (event.reason === "aborted" ? "Request was aborted" : "Error");
	if (message.stopReason === event.reason && message.errorMessage === errorMessage) return message;
	return { ...message, stopReason: event.reason, errorMessage };
}
