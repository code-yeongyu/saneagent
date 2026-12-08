import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type ContextProvenance,
	convertResponsesMessages,
	getContextProvenance,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { convertToLlm } from "../../../messages.ts";
import { findSessionBrief } from "../../../session-brief.ts";
import {
	buildContextEntries,
	buildSessionProjection,
	getSessionContextEntryId,
	SESSION_CONTEXT_ENTRY_ID,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "../../../session-manager.ts";
import type { EmitCompactionEvent } from "./openai-remote.ts";
import type { OpenAiRemoteCompactionDetails, OpenAiRemoteInputItem } from "./openai-remote-convert.ts";
import { getOpenAiRemoteCompactionDetails, isRecord, providerNativeItem } from "./openai-remote-convert.ts";
import {
	isOpenAiRemoteCompactionModel,
	matchesOpenAiRemoteCompactionIdentity,
	type OpenAiRemoteCompactionOrigin,
} from "./openai-remote-model.ts";

export const MISSING_REMOTE_REPLAY_ORIGIN_REASON = "missing-remote-replay-origin-provenance";
const REMOTE_REPLAY_ORIGIN_MISMATCH_REASON = "remote-replay-origin-mismatch";
const UNPROVEN_REMOTE_REPLAY_BOUNDARY_REASON = "unproven-remote-replay-boundary";
const OPENAI_REMOTE_REPLAY_BOUNDARY_SCOPE = "openai-remote-replay";
const OPENAI_RESPONSES_TOOL_CALL_PROVIDERS = new Set(["openai", "chatgpt-subscription", "opencode"]);

function latestRemoteCompaction(
	entries: SessionEntry[],
): { entryId: string; index: number; firstKeptEntryId: string; details: OpenAiRemoteCompactionDetails } | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "compaction") continue;
		const details = getOpenAiRemoteCompactionDetails(entry.details);
		if (details) return { entryId: entry.id, index, firstKeptEntryId: entry.firstKeptEntryId, details };
		return undefined;
	}
	return undefined;
}

type OpenAiRemoteReplayBoundary = ContextProvenance & {
	scope: typeof OPENAI_REMOTE_REPLAY_BOUNDARY_SCOPE;
	compactionEntryId: string;
	ordinal: number;
	expectedOrdinals: number[];
	/** The session's brief, kept as an explicit message in front of the replayed checkpoint (senpi#8307). */
	pinnedBrief?: true;
	integrity?: string;
};

type RemoteCompactionCheckpoint = {
	entryId: string;
	index: number;
	firstKeptEntryId: string;
	details: OpenAiRemoteCompactionDetails;
};

function checkpointContextEntries(entries: SessionEntry[], remote: RemoteCompactionCheckpoint): SessionEntry[] {
	const checkpointEntryIds = new Set(entries.slice(0, remote.index + 1).map((entry) => entry.id));
	return buildContextEntries(entries).filter((entry) => checkpointEntryIds.has(entry.id));
}

export function leadingPromptMessages(input: unknown): OpenAiRemoteInputItem[] {
	if (!Array.isArray(input)) return [];
	const result: OpenAiRemoteInputItem[] = [];
	for (const item of input) {
		if (!isRecord(item)) break;
		const role = item.role;
		if (role !== "system" && role !== "developer") break;
		result.push(providerNativeItem(item) ?? { role, content: typeof item.content === "string" ? item.content : [] });
	}
	return result;
}

function contextEntryIdOf(message: AgentMessage): unknown {
	return (
		(message as AgentMessage & { [SESSION_CONTEXT_ENTRY_ID]?: unknown })[SESSION_CONTEXT_ENTRY_ID] ??
		getSessionContextEntryId(message)
	);
}

/**
 * Matches the context message that carries the session's first user message (its brief): the newest compaction's
 * pinned copy, or the brief's own message entry. The provider-compacted payload never owns that message, so the brief
 * stays verbatim and exactly once beside it (senpi#8307).
 */
function sessionBriefMatcher(branchEntries: SessionEntry[]): (message: AgentMessage) => boolean {
	const holderId = findSessionBrief(buildSessionProjection(branchEntries).entries)?.holder.id;
	return (message) => holderId !== undefined && message.role === "user" && contextEntryIdOf(message) === holderId;
}

function isPinnedBriefItem(item: unknown, compactionEntryId: string): boolean {
	const boundary = replayBoundaryForInputItem(item);
	return boundary?.compactionEntryId === compactionEntryId && boundary.pinnedBrief === true;
}

/** Drop a provider-retained copy of a message the payload already carries explicitly, such as the pinned brief. */
function withoutExplicitCopies(
	replacementInput: readonly OpenAiRemoteInputItem[],
	explicit: readonly Record<string, unknown>[],
): OpenAiRemoteInputItem[] {
	const explicitContents = new Set(explicit.map((item) => JSON.stringify(item.content)));
	return replacementInput.filter(
		(item) => !("role" in item && item.role === "user" && explicitContents.has(JSON.stringify(item.content))),
	);
}

function replayBoundaryConversionOptions(model: Model<Api>): {
	includeSystemPrompt?: boolean;
	preserveTextSignatures?: boolean;
} {
	return model.api === "openai-codex-responses" ? { includeSystemPrompt: false, preserveTextSignatures: true } : {};
}

function isRemoteReplayBoundary(value: unknown): value is OpenAiRemoteReplayBoundary {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const boundary = value as Record<string, unknown>;
	return (
		boundary.scope === OPENAI_REMOTE_REPLAY_BOUNDARY_SCOPE &&
		typeof boundary.compactionEntryId === "string" &&
		typeof boundary.ordinal === "number" &&
		Array.isArray(boundary.expectedOrdinals) &&
		boundary.expectedOrdinals.every((ordinal) => typeof ordinal === "number") &&
		typeof boundary.integrity === "string"
	);
}

function replayBoundaryForInputItem(value: unknown): OpenAiRemoteReplayBoundary | undefined {
	const provenance = getContextProvenance(value);
	return isRemoteReplayBoundary(provenance) ? provenance : undefined;
}

function sameOrdinals(left: readonly number[], right: readonly number[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function emitReplayFallback(
	emit: EmitCompactionEvent | undefined,
	remote: RemoteCompactionCheckpoint,
	modelId: string,
	reason: string,
): void {
	emit?.({
		version: 1,
		action: "remote_fallback",
		route: "builtin.compaction.openai_remote",
		requestId: `replay:${remote.entryId}`,
		modelId,
		reason,
	});
}

function matchingReplayOrigin(
	persisted: OpenAiRemoteCompactionOrigin | undefined,
	current: OpenAiRemoteCompactionOrigin | undefined,
): boolean {
	return (
		persisted !== undefined &&
		current !== undefined &&
		persisted.endpoint === current.endpoint &&
		persisted.trustDomain === current.trustDomain &&
		persisted.authTenantFingerprint === current.authTenantFingerprint
	);
}

/**
 * Mark the exact checkpoint-owned messages before later context hooks run.
 * The markers carry entry identity, not payload values; the Responses converter
 * transports them as non-enumerable request-local metadata for final validation.
 */
export function markOpenAiRemoteReplayBoundary(
	messages: AgentMessage[],
	options: { model: Model<Api> | undefined; branchEntries: SessionEntry[] },
): AgentMessage[] {
	if (!isOpenAiRemoteCompactionModel(options.model)) return messages;
	const remote = latestRemoteCompaction(options.branchEntries);
	if (!remote?.details.origin || !matchesOpenAiRemoteCompactionIdentity(options.model, remote.details)) {
		return messages;
	}
	// One id per message: a compaction entry contributes its pinned first user message beside its summary.
	const entryIds = checkpointContextEntries(options.branchEntries, remote).flatMap((entry) =>
		sessionEntryToContextMessages(entry).map(() => entry.id),
	);
	if (
		entryIds.length === 0 ||
		messages.length < entryIds.length ||
		!entryIds.every((entryId, index) => {
			const message = messages[index];
			return message !== undefined && contextEntryIdOf(message) === entryId;
		})
	) {
		return messages;
	}

	const expectedOrdinals: number[] = [];
	const withBoundary = (message: AgentMessage, ordinal: number, pinnedBrief: boolean): AgentMessage => {
		const boundary: OpenAiRemoteReplayBoundary = {
			scope: OPENAI_REMOTE_REPLAY_BOUNDARY_SCOPE,
			compactionEntryId: remote.entryId,
			ordinal,
			expectedOrdinals,
			...(pinnedBrief ? { pinnedBrief: true as const } : {}),
		};
		return Object.assign({}, message, { __piContextProvenance: boundary }) as AgentMessage;
	};
	// The brief leaves the replaced region and leads it, after the checkpoint's system state (senpi#8307).
	const checkpoint = messages.slice(0, entryIds.length);
	const brief = checkpoint.find(sessionBriefMatcher(options.branchEntries));
	const replayed = checkpoint
		.filter((message) => message !== brief)
		.map((message, ordinal) => withBoundary(message, ordinal, false));
	if (brief) {
		const firstNonSystem = replayed.findIndex((message) => message.role !== "system");
		replayed.splice(firstNonSystem < 0 ? replayed.length : firstNonSystem, 0, withBoundary(brief, -1, true));
	}
	const marked = [...replayed, ...messages.slice(entryIds.length)];
	const baseline = convertResponsesMessages(
		options.model,
		normalizeContext({ messages: convertToLlm(marked) }),
		OPENAI_RESPONSES_TOOL_CALL_PROVIDERS,
		{ ...replayBoundaryConversionOptions(options.model), sealContextProvenance: true },
	);
	for (const item of baseline) {
		const boundary = replayBoundaryForInputItem(item);
		if (boundary?.compactionEntryId === remote.entryId && !boundary.pinnedBrief)
			expectedOrdinals.push(boundary.ordinal);
	}
	return expectedOrdinals.length > 0 ? marked : messages;
}

export function rewriteOpenAiPayloadWithRemoteCompaction(
	payload: unknown,
	options: {
		model: Model<Api> | undefined;
		branchEntries: SessionEntry[];
		origin?: OpenAiRemoteCompactionOrigin;
	},
	emit?: EmitCompactionEvent,
): unknown | undefined {
	if (!isOpenAiRemoteCompactionModel(options.model) || !isRecord(payload)) {
		return undefined;
	}
	const payloadInput = payload.input;
	if (!Array.isArray(payloadInput)) return undefined;
	const remote = latestRemoteCompaction(options.branchEntries);
	if (!remote) return undefined;
	if (!matchesOpenAiRemoteCompactionIdentity(options.model, remote.details)) {
		emitReplayFallback(emit, remote, options.model.id, "remote-replay-identity-mismatch");
		return undefined;
	}
	if (!remote.details.origin || !options.origin) {
		emitReplayFallback(emit, remote, options.model.id, MISSING_REMOTE_REPLAY_ORIGIN_REASON);
		return undefined;
	}
	if (!matchingReplayOrigin(remote.details.origin, options.origin)) {
		emitReplayFallback(emit, remote, options.model.id, REMOTE_REPLAY_ORIGIN_MISMATCH_REASON);
		return undefined;
	}

	const promptEnd = leadingPromptMessages(payloadInput).length;
	let checkpointStart = promptEnd;
	while (isPinnedBriefItem(payloadInput[checkpointStart], remote.entryId)) checkpointStart++;
	const allBoundaries = payloadInput
		.map(replayBoundaryForInputItem)
		.filter(
			(boundary): boundary is OpenAiRemoteReplayBoundary =>
				boundary?.compactionEntryId === remote.entryId && !boundary.pinnedBrief,
		);
	const expectedOrdinals = allBoundaries[0]?.expectedOrdinals;
	if (
		!expectedOrdinals ||
		expectedOrdinals.length === 0 ||
		allBoundaries.length !== expectedOrdinals.length ||
		payloadInput.length < checkpointStart + expectedOrdinals.length ||
		!allBoundaries.every(
			(boundary, index) =>
				sameOrdinals(boundary.expectedOrdinals, expectedOrdinals) && boundary.ordinal === expectedOrdinals[index],
		) ||
		!expectedOrdinals.every((ordinal: number, index: number) => {
			const boundary = replayBoundaryForInputItem(payloadInput[checkpointStart + index]);
			return (
				boundary?.compactionEntryId === remote.entryId &&
				boundary.ordinal === ordinal &&
				sameOrdinals(boundary.expectedOrdinals, expectedOrdinals)
			);
		})
	) {
		emitReplayFallback(emit, remote, options.model.id, UNPROVEN_REMOTE_REPLAY_BOUNDARY_REASON);
		return undefined;
	}

	const leading = payloadInput.slice(0, checkpointStart).filter(isRecord);
	const input = [
		...leading,
		...withoutExplicitCopies(remote.details.replacementInput, leading.slice(promptEnd)),
		...payloadInput.slice(checkpointStart + expectedOrdinals.length).filter(isRecord),
	];
	emit?.({
		version: 1,
		action: "remote_payload_rewritten",
		route: "builtin.compaction.openai_remote",
		modelId: options.model.id,
		compactionEntryId: remote.entryId,
		inputItemCount: input.length,
	});
	return { ...payload, input };
}
