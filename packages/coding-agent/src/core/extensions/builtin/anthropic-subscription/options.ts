import type { Api, Context, Model, SimpleStreamOptions, ThinkingBudgets, ThinkingLevel } from "@earendil-works/pi-ai";
import type { InstructionScope } from "../../../instruction-scope.ts";
import { grantHolds, SESSION_GRANT, sessionGrantSet } from "../../../session-grants.ts";
import { claudeSettingSources } from "./claude-setting-sources.ts";
import { sdkModelId } from "./context-window.ts";
import { presetAppendDeprecationGuidance } from "./guidance.ts";
import { extractAgentsAppend, extractProjectRulesAppend } from "./preset-append.ts";
import { claudeCodeInlineSettings, claudeCodeQueryEnvironment } from "./query-environment.ts";
import { requireAnthropicSubscriptionCwd } from "./session-cwd.ts";
import { extractSkillsAppend } from "./skill-locations.ts";
import type { EffortLevel, Options, ThinkingConfig } from "./sdk-boundary.ts";
import {
	type AnthropicSubscriptionProviderSettings,
	type AnthropicSubscriptionTokenInjection,
	loadAnthropicSubscriptionProviderSettingsFromDisk,
	loadInstructionScopeFromDisk,
	resolveClaudeAiConnectorsEnabled,
	resolveCompactionOwner,
	resolveSystemPromptMode,
} from "./settings.ts";
import { loadOverrideSystemPrompt, resolveCustomSystemPrompt } from "./system-prompt.ts";
import { BUILTIN_SDK_TOOLS, canUseTool, HOST_TOOL_DENIAL_HOOKS } from "./tools.ts";
import { projectTrustFor } from "../../../session-project-trust.ts";

/** `claude-cli`: a CLI-store account, whose own config dir links `projects` to the shared transcript root (senpi#4436). */
export type AnthropicSubscriptionAuthLane = AnthropicSubscriptionTokenInjection | "claude-cli";

export interface AnthropicSubscriptionQueryOptionsInput {
	readonly model: Model<Api>;
	readonly context: Context;
	readonly streamOptions?: SimpleStreamOptions;
	readonly cwd?: string;
	readonly providerSettings?: AnthropicSubscriptionProviderSettings;
	readonly authLane?: AnthropicSubscriptionAuthLane;
	readonly tools?: readonly string[];
	readonly pathToClaudeCodeExecutable?: string;
	readonly sessionId?: string;
	readonly onGuidance?: (text: string) => void;
	/** Where the user's own instructions may come from (omo#15455); read from the agent dir's settings when absent. */
	readonly instructionScope?: InstructionScope;
}

const ADAPTIVE_THINKING_MODEL_MARKERS = [
	"opus-4-6",
	"opus-4.6",
	"opus-4-7",
	"opus-4.7",
	"opus-4-8",
	"opus-4.8",
	"opus-5",
	"sonnet-4-6",
	"sonnet-4.6",
	"sonnet-5",
	"fable-5",
	"mythos-5",
] as const;

const NATIVE_XHIGH_EFFORT_MODEL_MARKERS = [
	"opus-4-7",
	"opus-4-8",
	"opus-5",
	"sonnet-5",
	"fable-5",
	"mythos-5",
] as const;

const DEFAULT_THINKING_BUDGETS: Required<ThinkingBudgets> = {
	minimal: 2048,
	low: 8192,
	medium: 16384,
	high: 31999,
	max: 63999,
};

function includesModelMarker(model: Model<Api>, markers: readonly string[]): boolean {
	const id = model.id.toLowerCase();
	return markers.some((marker) => id.includes(marker));
}

function forcedAdaptiveThinking(model: Model<Api>): boolean | undefined {
	const compat = model.compat;
	if (!compat || !("forceAdaptiveThinking" in compat)) return undefined;
	return typeof compat.forceAdaptiveThinking === "boolean" ? compat.forceAdaptiveThinking : undefined;
}

function supportsAdaptiveThinking(model: Model<Api>): boolean {
	return forcedAdaptiveThinking(model) ?? includesModelMarker(model, ADAPTIVE_THINKING_MODEL_MARKERS);
}

function supportsNativeXhighEffort(model: Model<Api>): boolean {
	return includesModelMarker(model, NATIVE_XHIGH_EFFORT_MODEL_MARKERS);
}

function isEffortLevel(value: string): value is EffortLevel {
	return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

function mapThinkingLevelToEffort(model: Model<Api>, level: ThinkingLevel): EffortLevel {
	const mapped = model.thinkingLevelMap?.[level];
	if (typeof mapped === "string" && isEffortLevel(mapped)) return mapped;
	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		case "xhigh":
			return supportsNativeXhighEffort(model) ? "xhigh" : "max";
		case "max":
			return "max";
	}
}

function mapThinkingTokens(reasoning: ThinkingLevel, thinkingBudgets: ThinkingBudgets | undefined): number {
	const budgetLevel = reasoning === "xhigh" ? "high" : reasoning;
	const customBudget = thinkingBudgets?.[budgetLevel];
	return typeof customBudget === "number" && Number.isFinite(customBudget) && customBudget > 0
		? customBudget
		: DEFAULT_THINKING_BUDGETS[budgetLevel];
}

export function buildAnthropicSubscriptionQueryOptions(input: AnthropicSubscriptionQueryOptionsInput): Options {
	const cwd = requireAnthropicSubscriptionCwd(input.cwd);
	const projectTrusted = projectTrustFor({ sessionId: input.sessionId, cwd });
	const providerSettings =
		input.providerSettings ?? loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrusted);
	const appendSystemPrompt = providerSettings.appendSystemPrompt !== false;
	const resolvedMode = resolveSystemPromptMode(providerSettings);
	const mode = resolvedMode.mode;
	if (input.sessionId !== undefined && input.onGuidance !== undefined) {
		const deprecation = presetAppendDeprecationGuidance({
			mode,
			conflict: resolvedMode.conflict,
			sessionId: input.sessionId,
		});
		if (deprecation !== undefined) input.onGuidance(deprecation);
	}
	const authLane = input.authLane ?? providerSettings.tokenInjection ?? "ambient";
	const scope = input.instructionScope ?? loadInstructionScopeFromDisk(cwd, projectTrusted);
	// The session's own policy (senpi#7944): without `context.files` no AGENTS.md is appended and no setting source loads.
	const grants = sessionGrantSet(input.streamOptions?.sessionGrants);
	const append =
		mode === "preset-append"
			? [
					grantHolds(grants, SESSION_GRANT.contextFiles) ? extractAgentsAppend(cwd, scope) : undefined,
					extractSkillsAppend(input.context.systemPrompt, cwd, input.sessionId),
					extractProjectRulesAppend(input.context.systemPrompt),
				].filter((part): part is string => part !== undefined)
			: [];
	const systemPrompt =
		mode === "preset-append"
			? { type: "preset" as const, preset: "claude_code" as const, append: append.join("\n\n") || undefined }
			: mode === "override"
				? loadOverrideSystemPrompt(providerSettings.systemPromptFile)
				: resolveCustomSystemPrompt(input.context.systemPrompt);
	const toolLessRequest = input.streamOptions?.toolChoice === "none";
	const emptyToolContext = (input.context.tools?.length ?? 0) === 0;
	const strictMcpConfig = toolLessRequest || (providerSettings.strictMcpConfig ?? !appendSystemPrompt);
	const senpiOwnsCompaction = resolveCompactionOwner(providerSettings) === "senpi";
	const claudeAiConnectorsEnabled = resolveClaudeAiConnectorsEnabled(providerSettings);
	const queryOptions: Options = {
		cwd,
		model: sdkModelId(input.model),
		tools: toolLessRequest || emptyToolContext ? [] : input.tools ? [...input.tools] : [...BUILTIN_SDK_TOOLS],
		permissionMode: "dontAsk",
		includePartialMessages: true,
		canUseTool,
		hooks: HOST_TOOL_DENIAL_HOOKS,
		systemPrompt,
		// Exactly one compaction owner: senpi by default, so Claude Code's native auto-compact is off
		// (senpi's overflow recovery covers the hard limit); `compactionOwner: "sdk"` hands it back.
		// configFingerprint hashes `settings`, so an owner or connector change restarts the resident process.
		settings: claudeCodeInlineSettings(senpiOwnsCompaction, claudeAiConnectorsEnabled),
		settingSources: claudeSettingSources(providerSettings, { mode, authLane, scope, ...(grants ? { grants } : {}) }),
	};
	queryOptions.env = claudeCodeQueryEnvironment(
		input.model,
		senpiOwnsCompaction,
		undefined,
		claudeAiConnectorsEnabled,
	);
	if (input.pathToClaudeCodeExecutable) queryOptions.pathToClaudeCodeExecutable = input.pathToClaudeCodeExecutable;
	if (toolLessRequest) queryOptions.maxTurns = 1;
	if (strictMcpConfig) queryOptions.extraArgs = { "strict-mcp-config": null };

	const reasoning = input.streamOptions?.reasoning;
	if (reasoning && supportsAdaptiveThinking(input.model)) {
		queryOptions.thinking = { type: "adaptive", display: "summarized" } satisfies ThinkingConfig;
		queryOptions.effort = mapThinkingLevelToEffort(input.model, reasoning);
	} else if (reasoning) {
		queryOptions.maxThinkingTokens = mapThinkingTokens(reasoning, input.streamOptions?.thinkingBudgets);
	}
	return queryOptions;
}
