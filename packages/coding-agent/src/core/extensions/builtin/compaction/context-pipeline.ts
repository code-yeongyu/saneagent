import { repairOrphanedToolResults } from "@earendil-works/pi-ai";
import { convertToLlm } from "../../../messages.ts";
import type { SessionEntry } from "../../../session-manager.ts";
import type { ContextEvent, ExtensionContext } from "../../types.ts";
import { BUILTIN_CONTEXT_REDUCTION_OPTIONS, reduceContextMessages } from "./context-reduction.ts";
import { reduceContextWithFrontier } from "./context-reduction-frontier.ts";
import { type ContextReductionState, createContextReductionState } from "./context-reduction-state.ts";
import { markOpenAiRemoteReplayBoundary } from "./openai-remote.ts";
import { isOpenAiRemoteCompactionModel } from "./openai-remote-model.ts";
import { admitContextToolResults } from "./orchestration.ts";
import { estimateTotalTokens } from "../../../compaction/overflow-retry.ts";
import { type EmergencyPruneLatch, hardLimitEmergencyPrune } from "./speculative.ts";

export { createContextReductionState, readContextReductionState } from "./context-reduction-state.ts";

export function buildCompactionContext(input: {
	event: ContextEvent;
	ctx: ExtensionContext;
	/** The branch the remote-compaction replay boundary is marked against; only that model reads it. */
	branchEntries?: SessionEntry[];
	contextWindow: number;
	/**
	 * Context window minus the model's output reserve. The emergency prune budgets against the
	 * space a request can actually occupy, so it must not see the full window.
	 */
	promptContextWindow: number;
	toolAdmissionEnabled: boolean;
	breakerFallback: boolean;
	laneOwnsCompaction: boolean;
	contextReductionState?: ContextReductionState;
	contextOverheadTokens?: number;
	contextReductionBlockBudgetRatio?: number;
	/** The smaller of the compaction threshold and the reserved prompt budget. */
	reductionCeilingTokens?: number;
	/**
	 * The lane replays into a resident transcript that only accepts appends, so no per-turn reduction
	 * runs, including the breaker fallback: a rewrite of an already-sent message diverges it.
	 */
	appendOnlyTranscript?: boolean;
	emergencyPruneLatch: EmergencyPruneLatch;
	/** Emits the compaction log event for a real emergency prune at its one true site. */
	logEmergencyPrune?: (fields: { route: string; tokensBefore: number; tokens: number }) => void;
}) {
	if (input.laneOwnsCompaction) {
		return repairOrphanedToolResults(convertToLlm(input.event.messages));
	}
	const admittedMessages = admitContextToolResults(
		input.event.messages,
		input.contextWindow,
		input.toolAdmissionEnabled,
	);
	const state = input.contextReductionState ?? createContextReductionState();
	const native = isOpenAiRemoteCompactionModel(input.ctx.model);
	const managed = input.appendOnlyTranscript !== true && !native;
	const sourceMessages = managed
		? reduceContextWithFrontier(admittedMessages, state, {
				unreducedMessages: input.event.messages,
				contextWindow: input.contextWindow,
				ceilingTokens: input.reductionCeilingTokens ?? input.promptContextWindow,
				overheadTokens: input.contextOverheadTokens ?? 0,
				blockBudgetRatio: input.contextReductionBlockBudgetRatio,
				force: input.breakerFallback,
			})
		: native && input.breakerFallback && input.appendOnlyTranscript !== true
			? reduceContextMessages(admittedMessages, BUILTIN_CONTEXT_REDUCTION_OPTIONS).messages
			: admittedMessages;
	// An append-only transcript already holds every message: dropping one diverges the sent stream and
	// the lane re-sends the whole history as a cold seed (oh-my-openagent#14073). Compaction is its remedy.
	const emergency =
		input.appendOnlyTranscript === true
			? { messages: sourceMessages, needsAggressiveCompaction: false }
			: hardLimitEmergencyPrune(
					sourceMessages,
					managed && state.engaged
						? Math.max(0, input.promptContextWindow - (input.contextOverheadTokens ?? 0))
						: input.promptContextWindow,
					input.emergencyPruneLatch,
				);
	// This is the ONE site that actually prunes, so the emergency_prune counter must be
	// emitted here. Engagement shows up either as a rewritten message array or as
	// needsAggressiveCompaction when nothing prunable remained.
	if (!input.laneOwnsCompaction && (emergency.needsAggressiveCompaction || emergency.messages !== sourceMessages)) {
		input.logEmergencyPrune?.({
			route: "context-event",
			tokensBefore: estimateTotalTokens(sourceMessages),
			tokens: estimateTotalTokens(emergency.messages),
		});
	}
	const marked = markOpenAiRemoteReplayBoundary(emergency.messages, {
		model: input.ctx.model,
		branchEntries: input.branchEntries ?? [],
	});
	const outgoing = repairOrphanedToolResults(convertToLlm(marked));
	const overhead = input.contextOverheadTokens ?? 0;
	const beforePrune = estimateTotalTokens(sourceMessages) + overhead;
	const afterPrune = estimateTotalTokens(outgoing) + overhead;
	if (
		managed &&
		(state.engaged || emergency.messages !== sourceMessages) &&
		(emergency.needsAggressiveCompaction || (afterPrune < beforePrune && input.emergencyPruneLatch.engaged))
	)
		state.compactionRequired = true;
	return outgoing;
}
