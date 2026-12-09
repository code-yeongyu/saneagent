import type { AssistantMessage, AssistantMessageEventStream } from "../types.ts";
import { removeToolCalls, rewriteHint } from "./recovery-stream-terminal.ts";
import type { StreamMessageProjection } from "./stream-wrapper-shared.ts";
import type { ToolCallFormat } from "./types.ts";

export type RecoveryStreamFailure = "collision" | "invalid_content_event_order" | "invalid_native_event_order";

const failureDetails: Record<RecoveryStreamFailure, { diagnosticType: string; errorMessage: string; status: string }> =
	{
		collision: {
			diagnosticType: "text_tool_call_recovery_collision",
			errorMessage: "Tool call ID collision in provider stream",
			status: "collision",
		},
		invalid_content_event_order: {
			diagnosticType: "text_tool_call_recovery_invalid_content_event",
			errorMessage: "Invalid assistant content event order",
			status: "invalid_content_event_order",
		},
		invalid_native_event_order: {
			diagnosticType: "text_tool_call_recovery_invalid_native_event",
			errorMessage: "Invalid native tool call event order",
			status: "invalid_native_event_order",
		},
	};

const recoveryFailureDiagnosticTypes = new Set(Object.values(failureDetails).map((details) => details.diagnosticType));

/** True when tool-call recovery ended the stream: a stream/protocol failure that another model cannot fix (senpi#5723). */
export function isToolCallRecoveryStreamFailure(message: Pick<AssistantMessage, "diagnostics">): boolean {
	return message.diagnostics?.some((diagnostic) => recoveryFailureDiagnosticTypes.has(diagnostic.type)) === true;
}

/** The refused event and the validator's state at that moment: what the provider stream actually sent. */
export type RecoveryFailureEvent = {
	type: string;
	index: number;
	blocks: number;
	activeIndex: number | null;
	activeKind: string | null;
	lastStartedIndex: number;
};

export function terminateRecoveryStreamForFailure(
	stream: AssistantMessageEventStream,
	projection: StreamMessageProjection,
	options: {
		source: AssistantMessage;
		failure: RecoveryStreamFailure;
		protocol: ToolCallFormat;
		event?: RecoveryFailureEvent;
	},
): void {
	const { source, failure, protocol, event } = options;
	const details = failureDetails[failure];
	projection.sync(source);
	const message = projection.finalize(source, false);
	const rewrittenFrom = removeToolCalls(message);
	message.stopReason = "error";
	message.errorMessage = details.errorMessage;
	message.diagnostics = [
		...(source.diagnostics ?? []),
		{
			type: details.diagnosticType,
			timestamp: Date.now(),
			details: { protocol, status: details.status, ...(event === undefined ? {} : { event }) },
		},
	];
	stream.push({ type: "error", reason: "error", error: message }, rewriteHint(rewrittenFrom));
	stream.end(message);
}
