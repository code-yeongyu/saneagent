import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { HistoryReducer } from "../../../session-history-reduce.ts";
import type { BeforeAgentStartEventResult, ExtensionAPI, ExtensionContext } from "../../types.ts";
import { POST_COMPACT_RESTORATION_CUSTOM_TYPE } from "./restoration-tracker.ts";

const CHECKPOINT_CUSTOM_TYPE = "compaction.agent-checkpoint";
const CHECKPOINT_SCHEMA = "senpi.compaction.agent-checkpoint.v1";
const RESTORATION_DIRECTIVE = "[restore checkpointed session agent configuration after compaction]";

export interface AgentCheckpoint {
	activeTools?: string[];
	thinkingLevel?: ThinkingLevel | null;
	modelId?: string | undefined;
	agentName?: string | null;
	timestamp?: number;
	model?: {
		provider: string;
		modelId: string;
	};
}

interface PersistedCheckpointPayload {
	schema: typeof CHECKPOINT_SCHEMA;
	data: AgentCheckpoint;
}

interface LegacyCaptureInput {
	agentName?: string;
	model?: {
		provider: string;
		modelId: string;
	};
	activeTools?: string[];
}

interface AppendEntryTarget {
	appendEntry<T = unknown>(customType: string, data?: T): void;
}

interface LegacyCheckpointSource {
	persistedCheckpoints?: AgentCheckpoint[];
	appendCalls?: Array<{ customType: string; data: unknown }>;
}

function isExtensionAPI(value: ExtensionAPI | LegacyCaptureInput): value is ExtensionAPI {
	return "getActiveTools" in value && "getThinkingLevel" in value;
}

/**
 * The latest agent name any custom entry recorded, folded without a full-history view: compaction captures it
 * while a run is active, when a materialized view of a long compacted session would be held until idle (senpi#3110).
 */
const latestAgentName: HistoryReducer<string | null> = {
	initial: () => null,
	add: (latest, entry) => {
		if (entry.type !== "custom" || !isRecord(entry.data)) return latest;
		if (typeof entry.data.agentName === "string") return entry.data.agentName;
		if (typeof entry.data.agent === "string") return entry.data.agent;
		return latest;
	},
};

function deriveAgentName(ctx: ExtensionContext): Promise<string | null> {
	return ctx.sessionManager.reduceHistory(latestAgentName);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function parseCheckpoint(value: unknown): AgentCheckpoint | null {
	if (!isRecord(value)) return null;
	if (value.schema === CHECKPOINT_SCHEMA && isRecord(value.data)) {
		return parseCheckpoint(value.data);
	}

	const activeTools = Array.isArray(value.activeTools)
		? value.activeTools.filter((tool): tool is string => typeof tool === "string")
		: [];
	const model = isRecord(value.model)
		? {
				provider: typeof value.model.provider === "string" ? value.model.provider : "",
				modelId: typeof value.model.modelId === "string" ? value.model.modelId : "",
			}
		: undefined;

	return {
		activeTools,
		thinkingLevel: typeof value.thinkingLevel === "string" ? (value.thinkingLevel as ThinkingLevel) : null,
		modelId: typeof value.modelId === "string" ? value.modelId : model?.modelId,
		agentName: typeof value.agentName === "string" ? value.agentName : null,
		timestamp: typeof value.timestamp === "number" ? value.timestamp : undefined,
		model,
	};
}

function serializeCheckpoint(checkpoint: AgentCheckpoint): PersistedCheckpointPayload & AgentCheckpoint {
	return {
		...checkpoint,
		schema: CHECKPOINT_SCHEMA,
		data: checkpoint,
	};
}

export function captureAgentCheckpoint(pi: ExtensionAPI, ctx: ExtensionContext): Promise<AgentCheckpoint>;
export function captureAgentCheckpoint(input: LegacyCaptureInput): AgentCheckpoint;
export function captureAgentCheckpoint(
	piOrInput: ExtensionAPI | LegacyCaptureInput,
	ctx?: ExtensionContext,
): AgentCheckpoint | Promise<AgentCheckpoint> {
	if (isExtensionAPI(piOrInput) && ctx) return captureLiveCheckpoint(piOrInput, ctx);

	const input = piOrInput as LegacyCaptureInput;
	return {
		activeTools: input.activeTools ?? [],
		thinkingLevel: null,
		modelId: input.model?.modelId,
		agentName: input.agentName ?? null,
		timestamp: Date.now(),
		model: input.model,
	};
}

export function persistCheckpoint(pi: ExtensionAPI, checkpoint: AgentCheckpoint): void;
export function persistCheckpoint(checkpoint: AgentCheckpoint, pi: AppendEntryTarget): void;
export function persistCheckpoint(
	piOrCheckpoint: ExtensionAPI | AgentCheckpoint,
	checkpointOrPi: AgentCheckpoint | AppendEntryTarget,
): void {
	if ("appendEntry" in piOrCheckpoint) {
		const checkpoint = checkpointOrPi as AgentCheckpoint;
		piOrCheckpoint.appendEntry(CHECKPOINT_CUSTOM_TYPE, serializeCheckpoint(checkpoint));
		return;
	}

	const pi = checkpointOrPi as AppendEntryTarget;
	pi.appendEntry(CHECKPOINT_CUSTOM_TYPE, serializeCheckpoint(piOrCheckpoint));
}

async function captureLiveCheckpoint(pi: ExtensionAPI, ctx: ExtensionContext): Promise<AgentCheckpoint> {
	// Everything but the agent name is read before the history fold, as of the capture call.
	const activeTools = pi.getActiveTools();
	const thinkingLevel = pi.getThinkingLevel();
	const model = ctx.model;
	const timestamp = Date.now();
	return {
		activeTools,
		thinkingLevel,
		modelId: model?.id,
		agentName: await deriveAgentName(ctx),
		timestamp,
		model: model ? { provider: model.provider, modelId: model.id } : undefined,
	};
}

/** The session's latest valid checkpoint, folded without a full-history view: this runs every turn (senpi#2537). */
const latestCheckpoint: HistoryReducer<AgentCheckpoint | null> = {
	initial: () => null,
	add: (latest, entry) =>
		entry.type === "custom" && entry.customType === CHECKPOINT_CUSTOM_TYPE
			? (parseCheckpoint(entry.data) ?? latest)
			: latest,
};

export function getLatestCheckpoint(ctx: ExtensionContext): Promise<AgentCheckpoint | null>;
export function getLatestCheckpoint(source: LegacyCheckpointSource): AgentCheckpoint | undefined;
export function getLatestCheckpoint(
	source: ExtensionContext | LegacyCheckpointSource,
): AgentCheckpoint | null | undefined | Promise<AgentCheckpoint | null> {
	if ("sessionManager" in source) return source.sessionManager.reduceHistory(latestCheckpoint);

	const checkpoints = source.persistedCheckpoints ?? [];
	if (checkpoints.length > 0) {
		return [...checkpoints].sort((left, right) => (right.timestamp ?? 0) - (left.timestamp ?? 0))[0];
	}

	const appended = source.appendCalls
		?.filter((call) => call.customType === CHECKPOINT_CUSTOM_TYPE)
		.map((call) => parseCheckpoint(call.data))
		.filter((checkpoint): checkpoint is AgentCheckpoint => checkpoint !== null);
	return appended?.sort((left, right) => (right.timestamp ?? 0) - (left.timestamp ?? 0))[0];
}

function buildRestorationHints(checkpoint: AgentCheckpoint): string {
	const modelId = checkpoint.modelId ?? checkpoint.model?.modelId;
	const lines = [
		RESTORATION_DIRECTIVE,
		"",
		"Restore checkpointed session configuration:",
		`- Agent: ${checkpoint.agentName ?? "unknown"}`,
		`- Tools: ${checkpoint.activeTools && checkpoint.activeTools.length > 0 ? checkpoint.activeTools.join(", ") : "none"}`,
		`- Model: ${modelId ?? "unknown"}`,
	];
	return lines.join("\n");
}

/**
 * One-shot delivery state for the checkpoint restoration directive.
 *
 * Before 2026-08-01 the directive was appended to the system prompt on every
 * request inside the 60s checkpoint window; it now rides the hidden post-compact
 * restoration message exactly once per checkpoint. See changes.md.
 */
export interface RestorationDirectiveState {
	deliveredCheckpointTimestamp: number | null;
}

export function createRestorationDirectiveState(): RestorationDirectiveState {
	return { deliveredCheckpointTimestamp: null };
}

function directiveMessage(checkpoint: AgentCheckpoint): NonNullable<BeforeAgentStartEventResult["message"]> {
	return {
		customType: POST_COMPACT_RESTORATION_CUSTOM_TYPE,
		content: buildRestorationHints(checkpoint),
		display: false,
	};
}

function withDirective(
	message: NonNullable<BeforeAgentStartEventResult["message"]>,
	checkpoint: AgentCheckpoint,
): NonNullable<BeforeAgentStartEventResult["message"]> {
	const hints = buildRestorationHints(checkpoint);
	const existing = typeof message.content === "string" ? message.content : undefined;
	if (existing === undefined) return message;
	return { ...message, content: `${hints}\n\n${existing}` };
}

/**
 * Attach the restoration directive to the one-shot post-compact message, once
 * per checkpoint. Returns the pending message unchanged when the checkpoint is
 * stale or its directive was already delivered.
 */
export function attachRestorationDirective(
	state: RestorationDirectiveState,
	checkpoint: AgentCheckpoint | null,
	message: BeforeAgentStartEventResult["message"] | undefined,
): BeforeAgentStartEventResult["message"] | undefined {
	if (!checkpoint) return message;
	const timestamp = checkpoint.timestamp ?? null;
	if (timestamp !== null && state.deliveredCheckpointTimestamp === timestamp) return message;
	state.deliveredCheckpointTimestamp = timestamp;
	return message ? withDirective(message, checkpoint) : directiveMessage(checkpoint);
}

export function injectRestorationDirective(systemPrompt: string, checkpoint: AgentCheckpoint): string;
export function injectRestorationDirective(
	checkpoint?: AgentCheckpoint,
	fallback?: { model?: { provider: string; modelId: string } },
): string;
export function injectRestorationDirective(
	systemPromptOrCheckpoint?: string | AgentCheckpoint,
	checkpointOrFallback?: AgentCheckpoint | { model?: { provider: string; modelId: string } },
): string {
	if (typeof systemPromptOrCheckpoint === "string") {
		const checkpoint = checkpointOrFallback as AgentCheckpoint;
		return `${systemPromptOrCheckpoint}\n\n${buildRestorationHints(checkpoint)}`;
	}

	if (checkpointOrFallback && "model" in checkpointOrFallback && checkpointOrFallback.model) {
		return `${RESTORATION_DIRECTIVE}\nModel: ${checkpointOrFallback.model.modelId}`;
	}

	return RESTORATION_DIRECTIVE;
}
