import OpenAI from "openai";
import type {
	ChatCompletionAssistantMessageParam,
	ChatCompletionChunk,
	ChatCompletionContentPart,
	ChatCompletionContentPartImage,
	ChatCompletionContentPartText,
	ChatCompletionDeveloperMessageParam,
	ChatCompletionMessageParam,
	ChatCompletionMessageToolCall,
	ChatCompletionSystemMessageParam,
	ChatCompletionToolMessageParam,
} from "openai/resources/chat/completions.js";
import type { FunctionParameters } from "openai/resources/shared.js";
import {
	calculateCost,
	clampThinkingLevel,
	inferOpenAIThinkingLevelMap,
	supportsMax,
	supportsXhigh,
} from "../models.ts";
import { readProviderDiagnostic } from "../provider-diagnostic.ts";
import type {
	AssistantMessage,
	CacheRetention,
	ChatTemplateKwargValue,
	ImageContent,
	JsonValue,
	Message,
	Model,
	OpenAICompletionsCompat,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingBudgets,
	ThinkingContent,
	ThinkingTokenBudgetField,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "../types.ts";
import { formatProviderError, normalizeProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import {
	formatGitHubCopilotToolLimitError,
	limitGitHubCopilotTools,
	recordGitHubCopilotToolLimit,
} from "../utils/github-copilot-tool-limit.ts";
import { shortHash } from "../utils/hash.ts";
import { headersToRecord } from "../utils/headers.ts";
import { parseStreamingJson } from "../utils/json-parse.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import {
	getOpenAICompletionsCompat as getCompat,
	type ResolvedOpenAICompletionsCompat,
} from "../utils/prompt-cache-ttl.ts";
import {
	awaitProviderTransport,
	iterateProviderTransport,
	openAICompatibleProviderDiagnosticFromError,
} from "../utils/provider-diagnostic-sources.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { retryProviderStreamRequest } from "../utils/provider-retry.ts";
import { reportedCount } from "../utils/reported-count.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import { primeStreamUntilContent, sendWithForcedToolChoiceFallback } from "../utils/tool-choice-fallback.ts";
import {
	normalizeToolParametersForMoonshot,
	normalizeToolParametersForOpenAICompat,
} from "../utils/tool-schema-compat.ts";
import {
	getCurrentTools,
	getDeclaredTools,
	resolveTranscript,
	resolveTranscriptTools,
	type TranscriptContext,
} from "../utils/transcript.ts";
import { withTransportActivity } from "../utils/transport-activity-fetch.ts";
import {
	appendGrammarToolInputJsonDelta,
	createGrammarToolInputProperties,
	type GrammarToolInputJsonBuffer,
	getGrammarToolInput,
	getJsonSchemaToolParameters,
	resolveGrammarConstrainedSampling,
	resolveJsonSchemaStrictSampling,
} from "./constrained-sampling.ts";
import { withGitHubCopilotFailureNote } from "./github-copilot-errors.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import { resolveOpenAIClientAuth } from "./openai-client-auth.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import {
	applyExtraBody,
	buildBaseOptions,
	clampMaxForOpenAI,
	clampThinkingBudgetToAnswerRoom,
	OPENAI_COMPLETIONS_RESERVED_BODY_KEYS,
	thinkingBudgetForLevel,
} from "./simple-options.ts";
import { transformMessages } from "./transform-messages.ts";

export {
	getOpenAICompletionsCompat as getCompat,
	type ResolvedOpenAICompletionsCompat,
} from "../utils/prompt-cache-ttl.ts";

type ChatCompletionChoiceWithUsage = ChatCompletionChunk.Choice & {
	usage?: Parameters<typeof parseChunkUsage>[0];
};
type OpenAICompletionsRequestParams = Omit<
	OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
	"max_tokens" | "reasoning_effort"
> & {
	max_tokens?: number | null;
	tool_stream?: boolean;
	enable_thinking?: boolean;
	chat_template_kwargs?: { enable_thinking: boolean; preserve_thinking: boolean };
	thinking?: { type: "enabled" | "disabled" } | string;
	reasoning_effort?: string;
	provider?: OpenAICompletionsCompat["openRouterRouting"];
	providerOptions?: { gateway: Record<string, string[]> };
	venice_parameters?: OpenAICompletionsCompat["veniceParameters"];
	session_id?: string;
};

type ReasoningEffort = NonNullable<OpenAICompletionsOptions["reasoningEffort"]>;
type ThinkingLevelMap = NonNullable<Model<"openai-completions">["thinkingLevelMap"]>;

const KIMI_K3_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	xhigh: null,
	max: "max",
} satisfies ThinkingLevelMap;

const DEEPSEEK_THINKING_LEVEL_MAP = {
	minimal: "high",
	low: "high",
	medium: "high",
	high: "high",
	xhigh: "max",
	max: "max",
} satisfies ThinkingLevelMap;

const OPENROUTER_DEEPSEEK_THINKING_LEVEL_MAP = {
	minimal: "high",
	low: "high",
	medium: "high",
	high: "high",
	xhigh: "high",
	max: "high",
} satisfies ThinkingLevelMap;

const MIMO_THINKING_LEVEL_MAP = {
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "high",
	max: null,
} satisfies ThinkingLevelMap;

const OLLAMA_THINKING_LEVEL_MAP = {
	off: "none",
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
	max: "high",
} satisfies ThinkingLevelMap;

function getThinkingLevelMap(
	model: Model<"openai-completions">,
	compat: ResolvedOpenAICompletionsCompat,
): ThinkingLevelMap | undefined {
	const inferred = inferOpenAIThinkingLevelMap(model);
	if (inferred !== undefined) return inferred;

	const id = model.id.toLowerCase();
	const isKimiK3 = id === "k3" || id.startsWith("k3-") || /(?:^|[/:-])kimi-k3(?:$|[/.:_-])/.test(id);
	const isDeepSeek = id.includes("deepseek");
	const isMiMo = /\bmimo\b/.test(id);
	const isGlm5x = /(?:^|[/:-])glm-5\.[23](?:$|[/.:_-])/.test(id);

	if (model.provider === "ollama") {
		return OLLAMA_THINKING_LEVEL_MAP;
	}
	if (isKimiK3) {
		return KIMI_K3_THINKING_LEVEL_MAP;
	}
	if (compat.thinkingFormat === "openrouter" && isDeepSeek) {
		return OPENROUTER_DEEPSEEK_THINKING_LEVEL_MAP;
	}
	if ((compat.thinkingFormat === "openai" || compat.thinkingFormat === "openrouter") && isMiMo) {
		return MIMO_THINKING_LEVEL_MAP;
	}
	if (isDeepSeek) {
		return DEEPSEEK_THINKING_LEVEL_MAP;
	}
	if (isGlm5x) {
		if (compat.thinkingFormat === "zai") {
			return DEEPSEEK_THINKING_LEVEL_MAP;
		}
		if (compat.thinkingFormat === "openrouter") {
			return { xhigh: "xhigh" };
		}
		return { max: "max" };
	}

	return undefined;
}

function resolveReasoningEffort(
	thinkingLevelMap: ThinkingLevelMap | undefined,
	effort: ReasoningEffort,
): string | undefined {
	const mapped = thinkingLevelMap?.[effort];
	return mapped === undefined ? effort : typeof mapped === "string" ? mapped : undefined;
}

/**
 * Check if conversation messages contain tool calls or tool results.
 * This is needed because Anthropic (via proxy) requires the tools param
 * to be present when messages include tool_calls or tool role messages.
 */
function hasToolHistory(messages: Message[]): boolean {
	for (const msg of messages) {
		if (msg.role === "toolResult") {
			return true;
		}
		if (msg.role === "assistant") {
			if (msg.content.some((block) => block.type === "toolCall")) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Kimi `deferredToolsMode`: a current tool named by any tool result's `addedToolNames` leaves the
 * top-level `tools` field and is loaded by a Kimi tools system message after that result.
 */
function resolveKimiDeferredTools(
	messages: readonly Message[],
	compat: ResolvedOpenAICompletionsCompat,
): ReadonlyMap<string, Tool> {
	const deferred = new Map<string, Tool>();
	if (compat.deferredToolsMode !== "kimi") return deferred;
	const names = new Set<string>();
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		for (const name of message.addedToolNames ?? []) names.add(name);
	}
	for (const tool of getCurrentTools(messages)) {
		if (names.has(tool.name)) deferred.set(tool.name, tool);
	}
	return deferred;
}

function isTextContentBlock(block: { type: string }): block is TextContent {
	return block.type === "text";
}

function isThinkingContentBlock(block: { type: string }): block is ThinkingContent {
	return block.type === "thinking";
}

function isToolCallBlock(block: { type: string }): block is ToolCall {
	return block.type === "toolCall";
}

function isImageContentBlock(block: { type: string }): block is ImageContent {
	return block.type === "image";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function getOpenRouterRawMetadata(error: unknown): string | undefined {
	if (!isRecord(error) || !isRecord(error.error) || !isRecord(error.error.metadata)) return undefined;
	const rawMetadata = error.error.metadata.raw;
	return typeof rawMetadata === "string" ? rawMetadata : undefined;
}

function isForcedOpenAICompletionsToolChoice(
	toolChoice: OpenAICompletionsRequestParams["tool_choice"] | undefined,
): boolean {
	return toolChoice !== undefined && toolChoice !== "auto" && toolChoice !== "none";
}

/** A chunk that carries model output or a finish: text, reasoning, a tool call, or a finish_reason. */
function chatChunkHasContent(chunk: unknown): boolean {
	if (!isRecord(chunk) || !Array.isArray(chunk.choices)) return false;
	return chunk.choices.some((choice: unknown) => {
		if (!isRecord(choice)) return false;
		if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) return true;
		const delta = choice.delta;
		if (!isRecord(delta)) return false;
		if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
		return ["content", "reasoning_content", "reasoning", "reasoning_text"].some(
			(field) => typeof delta[field] === "string" && (delta[field] as string).length > 0,
		);
	});
}

function isReasoningDetailObject(detail: unknown): detail is Record<string, unknown> {
	return typeof detail === "object" && detail !== null && !Array.isArray(detail);
}

function hasValidCommonReasoningDetailFields(candidate: Record<string, unknown>): boolean {
	return (
		(candidate.id === undefined || candidate.id === null || typeof candidate.id === "string") &&
		(candidate.format === undefined || typeof candidate.format === "string") &&
		(candidate.index === undefined || typeof candidate.index === "number")
	);
}

function isOpenAIReasoningDetail(detail: unknown): detail is OpenAIReasoningDetail {
	if (!isReasoningDetailObject(detail) || !hasValidCommonReasoningDetailFields(detail)) {
		return false;
	}
	switch (detail.type) {
		case "reasoning.summary":
			return typeof detail.summary === "string";
		case "reasoning.encrypted":
			return typeof detail.data === "string";
		case "reasoning.text":
			return (
				typeof detail.text === "string" &&
				(detail.signature === undefined || detail.signature === null || typeof detail.signature === "string")
			);
		default:
			return false;
	}
}

export interface OpenAICompletionsOptions extends StreamOptions {
	toolChoice?: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption;
	reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Token budgets per thinking level. Used when `compat.thinkingTokenBudgetField` or `compat.supportsThinkingTokenBudget` is set, or by `{ "$var": "thinking.budget" }`. */
	thinkingBudgets?: ThinkingBudgets;
}

export interface ConvertCompletionsMessagesOptions {
	preserveThinking?: boolean;
	grammarToolInputProperties?: ReadonlyMap<string, string>;
}

interface OpenAICompatCacheControl {
	type: "ephemeral";
	ttl?: string;
}

type ResolvedChatTemplateKwargValue = string | number | boolean | null;

type ChatCompletionInstructionMessageParam = ChatCompletionDeveloperMessageParam | ChatCompletionSystemMessageParam;

type KimiToolSystemMessageParam = {
	role: "system";
	tools: OpenAI.Chat.Completions.ChatCompletionTool[];
};

type OpenAIReasoningDetailBase = Record<string, JsonValue> & {
	id?: string | null;
	format?: string;
	index?: number;
};

type OpenAIReasoningSummaryDetail = OpenAIReasoningDetailBase & {
	type: "reasoning.summary";
	summary: string;
};

type OpenAIEncryptedReasoningDetail = OpenAIReasoningDetailBase & {
	type: "reasoning.encrypted";
	data: string;
};

type OpenAIReasoningTextDetail = OpenAIReasoningDetailBase & {
	type: "reasoning.text";
	text: string;
	signature?: string | null;
};

type OpenAIReasoningDetail = OpenAIReasoningSummaryDetail | OpenAIEncryptedReasoningDetail | OpenAIReasoningTextDetail;

function parseOpenAIReasoningDetails(signature: string | undefined): OpenAIReasoningDetail[] | undefined {
	if (!signature) return undefined;
	try {
		const parsed = JSON.parse(signature) as unknown;
		return Array.isArray(parsed) && parsed.length > 0 && parsed.every(isOpenAIReasoningDetail) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function parseLegacyEncryptedReasoningDetail(
	signature: string | undefined,
): OpenAIEncryptedReasoningDetail | undefined {
	if (!signature) return undefined;
	try {
		const parsed = JSON.parse(signature) as unknown;
		return isOpenAIReasoningDetail(parsed) &&
			parsed.type === "reasoning.encrypted" &&
			typeof parsed.id === "string" &&
			parsed.id.length > 0 &&
			parsed.data.length > 0
			? parsed
			: undefined;
	} catch {
		return undefined;
	}
}

// Keep the wire location in the existing opaque transcript slot without rewriting legacy signatures.
function parseProxyGoogleThoughtSignature(signature: string | undefined) {
	if (!signature?.startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(signature);
		if (isRecord(parsed) && typeof parsed.openAICompletionsGoogleThoughtSignature === "string") {
			return {
				google: parsed.openAICompletionsGoogleThoughtSignature,
				providerSpecific: typeof parsed.providerSpecific === "string" ? parsed.providerSpecific : undefined,
			};
		}
	} catch {
		// A signature from older history may be opaque text rather than JSON.
		return undefined;
	}
	return undefined;
}

function withProviderThoughtSignature<TCall extends ChatCompletionMessageToolCall>(
	call: TCall,
	thoughtSignature: string | undefined,
): TCall {
	const googleSignature = parseProxyGoogleThoughtSignature(thoughtSignature);
	if (googleSignature) {
		return {
			...call,
			extra_content: { google: { thought_signature: googleSignature.google } },
			...(googleSignature.providerSpecific === undefined
				? {}
				: { provider_specific_fields: { thought_signature: googleSignature.providerSpecific } }),
		};
	}
	if (!thoughtSignature || parseLegacyEncryptedReasoningDetail(thoughtSignature) !== undefined) return call;
	return { ...call, provider_specific_fields: { thought_signature: thoughtSignature } };
}

function fillMissingCommonReasoningDetailFields(
	target: OpenAIReasoningDetailBase,
	source: OpenAIReasoningDetail,
): void {
	target.id ??= source.id;
	target.format ||= source.format;
	target.index ??= source.index;
}

function appendOpenAIReasoningDetail(details: OpenAIReasoningDetail[], detail: OpenAIReasoningDetail): void {
	const lastDetail = details[details.length - 1];
	if (detail.type === "reasoning.text" && lastDetail?.type === "reasoning.text") {
		lastDetail.text += detail.text;
		lastDetail.signature ||= detail.signature;
		fillMissingCommonReasoningDetailFields(lastDetail, detail);
		return;
	}
	if (detail.type === "reasoning.summary" && lastDetail?.type === "reasoning.summary") {
		lastDetail.summary += detail.summary;
		fillMissingCommonReasoningDetailFields(lastDetail, detail);
		return;
	}
	details.push({ ...detail });
}

/**
 * Build a replayed entry from the provider's INPUT schema instead of echoing the stored
 * object. A parsed detail is an open record: `isOpenAIReasoningDetail` type-checks the
 * fields it knows and lets every other key through, so anything a provider streams or an
 * earlier build persisted would otherwise travel back on the next request. A gateway that
 * validates its input reasoning schema rejects such a key ("the reasoning_details at
 * position N entry 0 must not contain streaming index"), and because the key lives in
 * stored history the conversation is wedged for good. Removing one field by name only ever
 * fixes the field that was observed; constructing the entry makes every unknown key absent
 * by construction, which is how `assistantMsg.tool_calls` is already built below.
 *
 * The rule this encodes: replay `type`, the optional common fields, and exactly the payload
 * the type defines. Fields that reassemble a stream (`index`, chunk ordinals) or describe
 * the response are consumed here and never echoed, while opaque replay tokens (`id`,
 * `format`, `signature`, `data`) are forwarded verbatim because only the provider knows what
 * it validates inside them. `null` survives where the schema allows it, since the provider
 * sent it. The switch is exhaustive over the same union `isOpenAIReasoningDetail` validates,
 * so a new detail type or payload field fails to compile until both sides agree.
 */
function toReplayableReasoningDetail(detail: OpenAIReasoningDetail): OpenAIReasoningDetail {
	const common: OpenAIReasoningDetailBase = {};
	if (detail.id !== undefined) common.id = detail.id;
	if (detail.format !== undefined) common.format = detail.format;
	switch (detail.type) {
		case "reasoning.text": {
			const replayable: OpenAIReasoningTextDetail = { ...common, type: "reasoning.text", text: detail.text };
			if (detail.signature !== undefined) replayable.signature = detail.signature;
			return replayable;
		}
		case "reasoning.summary":
			return { ...common, type: "reasoning.summary", summary: detail.summary };
		case "reasoning.encrypted":
			return { ...common, type: "reasoning.encrypted", data: detail.data };
	}
}

function toReplayableReasoningDetails(details: readonly OpenAIReasoningDetail[]): OpenAIReasoningDetail[] {
	return details.map(toReplayableReasoningDetail);
}

type OpenAICompletionsReasoningField = "reasoning" | "reasoning_content" | "reasoning_text";

const OPENAI_COMPLETIONS_REASONING_FIELDS: readonly OpenAICompletionsReasoningField[] = [
	"reasoning",
	"reasoning_content",
	"reasoning_text",
];

function isOpenAICompletionsReasoningField(value: string): value is OpenAICompletionsReasoningField {
	return OPENAI_COMPLETIONS_REASONING_FIELDS.some((field) => field === value);
}

type ChatCompletionAssistantMessageParamWithReasoning = ChatCompletionAssistantMessageParam &
	Partial<Record<OpenAICompletionsReasoningField, string>> & {
		reasoning_details?: JsonValue[];
	};

type ChatCompletionTextPartWithCacheControl = ChatCompletionContentPartText & {
	cache_control?: OpenAICompatCacheControl;
};

type ChatCompletionToolWithCacheControl = OpenAI.Chat.Completions.ChatCompletionTool & {
	cache_control?: OpenAICompatCacheControl;
};

function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention {
	if (cacheRetention) {
		return cacheRetention;
	}
	if (getProviderEnvValue("PI_CACHE_RETENTION", env) === "long") {
		return "long";
	}
	return "short";
}

export const stream: StreamFunction<"openai-completions", OpenAICompletionsOptions> = (
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options?: OpenAICompletionsOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream({ captureBlocks: true });
	const normalizedContext = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};

		// `reasoning_details` are replay metadata, not user-visible stream deltas.
		// Keep them in memory during streaming and serialize once when the block is finalized.
		const streamedReasoningDetails = new Map<ThinkingContent, OpenAIReasoningDetail[]>();
		const applyStreamedReasoningDetails = (block: ThinkingContent): void => {
			const details = streamedReasoningDetails.get(block);
			if (details !== undefined) {
				block.thinkingSignature = JSON.stringify(details);
				streamedReasoningDetails.delete(block);
			}
		};

		try {
			const clientAuth = resolveOpenAIClientAuth(model.provider, options?.apiKey, options?.headers);
			const compat = getCompat(model);
			const grammarToolInputProperties = createGrammarToolInputProperties(
				getDeclaredTools(normalizedContext.messages),
				compat.supportsOpenAIGrammarTools,
			);
			const cacheRetention = resolveCacheRetention(options?.cacheRetention ?? model.cacheRetention, options?.env);
			const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
			const client = createClient(
				model,
				normalizedContext,
				clientAuth.apiKey,
				clientAuth.headers,
				withTransportActivity(options?.fetch, options?.onTransportActivity),
				cacheSessionId,
				compat,
			);
			let params = buildParams(
				model,
				normalizedContext,
				options,
				compat,
				cacheRetention,
				grammarToolInputProperties,
			);
			const nextParams = await options?.onPayload?.(params, model);
			if (nextParams !== undefined) {
				params = nextParams as OpenAICompletionsRequestParams;
			}
			params = normalizeRequestToolSchemas(params, compat);
			const limitedTools = limitGitHubCopilotTools(model.provider, params.tools, params.tool_choice);
			if (limitedTools.omittedCount > 0) {
				params = { ...params, tools: limitedTools.tools };
				recordGitHubCopilotToolLimit(output, limitedTools.omittedCount);
			}
			const requestOptions = {
				...(options?.signal ? { signal: options.signal } : {}),
				...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
				maxRetries: 0,
			};
			const createChatCompletion = client.chat.completions.create.bind(client.chat.completions) as (
				body: OpenAICompletionsRequestParams,
				requestConfig: typeof requestOptions,
			) => { withResponse(): Promise<{ data: AsyncIterable<ChatCompletionChunk>; response: Response }> };
			const createStream = async (body: OpenAICompletionsRequestParams) => {
				const { data, response } = await awaitProviderTransport(
					() => createChatCompletion(body, requestOptions).withResponse(),
					openAICompatibleProviderDiagnosticFromError,
				);
				return { data: iterateProviderTransport(data, openAICompatibleProviderDiagnosticFromError), response };
			};
			const createRequest = async () => {
				const sent = await sendWithForcedToolChoiceFallback({
					target: model,
					params,
					acceptsForcedToolChoice: compat.supportsForcedToolChoice !== false,
					isForced: isForcedOpenAICompletionsToolChoice,
					// A keepalive gateway answers 200 and refuses a forced choice in-band (senpi#2801): a forced
					// request is read up to its first content so that refusal can still be retried.
					send: async (sentParams) => {
						const created = await createStream(sentParams);
						if (!isForcedOpenAICompletionsToolChoice(sentParams.tool_choice)) return created;
						return { ...created, data: await primeStreamUntilContent(created.data, chatChunkHasContent) };
					},
				});
				params = sent.params;
				return sent.result;
			};
			const { stream: openaiStream } = await retryProviderStreamRequest(
				async () => {
					const { data, response } = await createRequest();
					await options?.onResponse?.(
						{ status: response.status, headers: headersToRecord(response.headers) },
						model,
					);
					return { stream: data, metadata: response };
				},
				{ maxRetries: options?.maxRetries, maxRetryDelayMs: options?.maxRetryDelayMs, signal: options?.signal },
			);
			stream.push({ type: "start", partial: output });

			interface StreamingToolCallBlock extends ToolCall {
				partialArgs?: string;
				customInput?: {
					property: string;
					jsonBuffer: GrammarToolInputJsonBuffer;
				};
				streamIndex?: number;
			}
			type StreamingBlock = TextContent | ThinkingContent | StreamingToolCallBlock;
			type StreamingToolCallDelta = {
				index?: number;
				id?: string;
				type?: string;
				function?: { name?: string; arguments?: string };
				custom?: { name?: string; input?: string };
				provider_specific_fields?: { thought_signature?: unknown };
				extra_content?: { google?: { thought_signature?: unknown } };
			};

			let textBlock: TextContent | null = null;
			let thinkingBlock: ThinkingContent | null = null;
			let activeBlock: StreamingBlock | null = null;
			let deferMixedEvents = false;
			let hasFinishReason = false;
			const deferredTextDeltas: string[] = [];
			const deferredThinkingDeltas: string[] = [];
			const deferredToolCallDeltas = new Map<StreamingToolCallBlock, string[]>();
			const toolCallBlocksByIndex = new Map<number, StreamingToolCallBlock>();
			const toolCallBlocksById = new Map<string, StreamingToolCallBlock>();
			const blocks = output.content as StreamingBlock[];
			const getContentIndex = (block: StreamingBlock) => blocks.indexOf(block);
			const getCustomToolCallInput = (block: StreamingToolCallBlock): string => {
				const property = block.customInput?.property;
				if (property === undefined) return "";
				const value = block.arguments[property];
				return typeof value === "string" ? value : "";
			};
			const appendCustomToolCallInput = (
				block: StreamingToolCallBlock,
				nextInput: string,
				close: boolean,
			): string | undefined => {
				const customInput = block.customInput;
				if (!customInput) return undefined;
				const delta = appendGrammarToolInputJsonDelta(
					customInput.jsonBuffer,
					customInput.property,
					nextInput,
					close,
				);
				block.arguments = { [customInput.property]: nextInput };
				return delta;
			};
			const finishBlock = (block: StreamingBlock) => {
				const contentIndex = getContentIndex(block);
				if (contentIndex === -1) {
					return;
				}
				if (block.type === "text") {
					stream.push({
						type: "text_end",
						contentIndex,
						content: block.text,
						partial: output,
					});
				} else if (block.type === "thinking") {
					applyStreamedReasoningDetails(block);
					stream.push({
						type: "thinking_end",
						contentIndex,
						content: block.thinking,
						partial: output,
					});
				} else if (block.type === "toolCall") {
					if (block.customInput) {
						const delta = appendCustomToolCallInput(block, getCustomToolCallInput(block), true);
						if (delta !== undefined) {
							stream.push({
								type: "toolcall_delta",
								contentIndex,
								delta,
								partial: output,
							});
						}
					} else {
						block.arguments = parseStreamingJson(block.partialArgs);
					}
					// Finalize in-place and strip the scratch buffers so replay only
					// carries parsed arguments.
					delete block.partialArgs;
					delete block.customInput;
					delete block.streamIndex;
					stream.push({
						type: "toolcall_end",
						contentIndex,
						toolCall: block,
						partial: output,
					});
				}
			};
			const finishActiveBlock = () => {
				if (!activeBlock) return;
				finishBlock(activeBlock);
				activeBlock = null;
			};
			const ensureTextBlock = () => {
				if (!textBlock) {
					if (!deferMixedEvents) {
						finishActiveBlock();
						thinkingBlock = null;
					}
					textBlock = { type: "text", text: "" };
					blocks.push(textBlock);
					if (!deferMixedEvents) {
						activeBlock = textBlock;
						stream.push({ type: "text_start", contentIndex: getContentIndex(textBlock), partial: output });
					}
				}
				return textBlock;
			};
			const ensureThinkingBlock = (thinkingSignature: string) => {
				if (!thinkingBlock) {
					if (!deferMixedEvents) {
						finishActiveBlock();
						textBlock = null;
					}
					thinkingBlock = {
						type: "thinking",
						thinking: "",
						thinkingSignature,
					};
					blocks.push(thinkingBlock);
					if (!deferMixedEvents) {
						activeBlock = thinkingBlock;
						stream.push({
							type: "thinking_start",
							contentIndex: getContentIndex(thinkingBlock),
							partial: output,
						});
					}
				}
				return thinkingBlock;
			};
			const ensureToolCallBlock = (toolCall: StreamingToolCallDelta) => {
				const streamIndex = typeof toolCall.index === "number" ? toolCall.index : undefined;
				const name = toolCall.function?.name ?? toolCall.custom?.name ?? "";
				let block = streamIndex !== undefined ? toolCallBlocksByIndex.get(streamIndex) : undefined;
				if (!block && toolCall.id) {
					block = toolCallBlocksById.get(toolCall.id);
				}
				if (!block) {
					if (!deferMixedEvents) {
						finishActiveBlock();
						textBlock = null;
						thinkingBlock = null;
					}
					// Note: the "input" fallback here should/must not be taken.  in case the LLM makes up
					// a tool we don't knwo about, we at least have a place to stash our stuff.
					const customInputProperty =
						toolCall.custom && !toolCall.function ? (grammarToolInputProperties.get(name) ?? "input") : undefined;
					const hasCustomInput = customInputProperty !== undefined;
					block = {
						type: "toolCall",
						id: toolCall.id || "",
						name,
						arguments: hasCustomInput ? { [customInputProperty]: "" } : {},
						partialArgs: hasCustomInput ? undefined : "",
						customInput: hasCustomInput
							? { property: customInputProperty, jsonBuffer: { input: "", started: false, closed: false } }
							: undefined,
						streamIndex,
					};
					if (streamIndex !== undefined) {
						toolCallBlocksByIndex.set(streamIndex, block);
					}
					if (toolCall.id) {
						toolCallBlocksById.set(toolCall.id, block);
					}
					blocks.push(block);
					if (!deferMixedEvents) {
						activeBlock = block;
						stream.push({
							type: "toolcall_start",
							contentIndex: getContentIndex(block),
							partial: output,
						});
					}
				}
				if (streamIndex !== undefined && block.streamIndex === undefined) {
					block.streamIndex = streamIndex;
					toolCallBlocksByIndex.set(streamIndex, block);
				}
				if (toolCall.id) {
					toolCallBlocksById.set(toolCall.id, block);
				}
				if (!block.name && name) {
					block.name = name;
				}
				if (toolCall.custom && !toolCall.function && !block.customInput) {
					const customInputProperty = grammarToolInputProperties.get(block.name) ?? "input";
					block.arguments = { [customInputProperty]: "" };
					block.customInput = {
						property: customInputProperty,
						jsonBuffer: { input: "", started: false, closed: false },
					};
					delete block.partialArgs;
				}
				return block;
			};
			const flushDeferredBlocks = () => {
				for (const block of blocks) {
					const contentIndex = getContentIndex(block);
					if (block.type === "text") {
						stream.push({ type: "text_start", contentIndex, partial: output }, { offset: 0 });
						for (const delta of deferredTextDeltas) {
							stream.push({ type: "text_delta", contentIndex, delta, partial: output });
						}
					} else if (block.type === "thinking") {
						stream.push({ type: "thinking_start", contentIndex, partial: output }, { offset: 0 });
						for (const delta of deferredThinkingDeltas) {
							stream.push({ type: "thinking_delta", contentIndex, delta, partial: output });
						}
					} else {
						const rawArgumentPrefix = (deferredToolCallDeltas.get(block) ?? []).join("");
						stream.push(
							{ type: "toolcall_start", contentIndex, partial: output },
							{
								rawArgumentPrefix,
								parsedThrough: rawArgumentPrefix.length,
								offset: 0,
							},
						);
						for (const delta of deferredToolCallDeltas.get(block) ?? []) {
							stream.push({ type: "toolcall_delta", contentIndex, delta, partial: output });
						}
					}
					finishBlock(block);
				}
			};

			for await (const chunk of openaiStream) {
				await options?.onProviderStreamEvent?.(chunk, model);
				if (!chunk || typeof chunk !== "object") continue;

				// OpenAI documents ChatCompletionChunk.id as the unique chat completion identifier,
				// and each chunk in a streamed completion carries the same id.
				output.responseId ||= chunk.id;
				if (typeof chunk.model === "string" && chunk.model.length > 0 && chunk.model !== model.id) {
					output.responseModel ||= chunk.model;
				}
				if (chunk.usage) {
					output.usage = parseChunkUsage(chunk.usage, model);
				}

				const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
				if (!choice) continue;

				// Fallback: some providers (e.g., Moonshot) return usage
				// in choice.usage instead of the standard chunk.usage
				const choiceUsage = (choice as ChatCompletionChoiceWithUsage).usage;
				if (!chunk.usage && choiceUsage) {
					output.usage = parseChunkUsage(choiceUsage, model);
				}

				if (choice.finish_reason) {
					output.rawStopReason = choice.finish_reason;
					const finishReasonResult = mapStopReason(choice.finish_reason);
					output.stopReason = finishReasonResult.stopReason;
					if (finishReasonResult.errorMessage) {
						output.errorMessage = finishReasonResult.errorMessage;
					}
					hasFinishReason = true;
				}

				if (choice.delta) {
					const contentDelta =
						typeof choice.delta.content === "string" && choice.delta.content.length > 0
							? choice.delta.content
							: null;
					const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];
					const deltaFields = choice.delta as Record<string, unknown>;
					let foundReasoningField: string | null = null;
					for (const field of reasoningFields) {
						const value = deltaFields[field];
						if (typeof value === "string" && value.length > 0) {
							foundReasoningField = field;
							break;
						}
					}
					if (blocks.length === 0 && contentDelta && foundReasoningField) {
						deferMixedEvents = true;
					}

					if (contentDelta) {
						const block = ensureTextBlock();
						block.text += contentDelta;
						if (deferMixedEvents) {
							deferredTextDeltas.push(contentDelta);
						} else {
							stream.push({
								type: "text_delta",
								contentIndex: getContentIndex(block),
								delta: contentDelta,
								partial: output,
							});
						}
					}

					// Some endpoints return reasoning in reasoning_content (llama.cpp),
					// or reasoning (other openai compatible endpoints)
					// Use the first non-empty reasoning field to avoid duplication
					// (e.g., chutes.ai returns both reasoning_content and reasoning with same content)
					if (foundReasoningField) {
						const delta = deltaFields[foundReasoningField];
						if (typeof delta === "string" && delta.length > 0) {
							const thinkingSignature =
								model.provider === "opencode-go" && foundReasoningField === "reasoning"
									? "reasoning_content"
									: foundReasoningField;
							const block = ensureThinkingBlock(thinkingSignature);
							block.thinking += delta;
							if (deferMixedEvents) {
								deferredThinkingDeltas.push(delta);
							} else {
								stream.push({
									type: "thinking_delta",
									contentIndex: getContentIndex(block),
									delta,
									partial: output,
								});
							}
						}
					}

					if (choice?.delta?.tool_calls) {
						for (const toolCall of choice.delta.tool_calls as StreamingToolCallDelta[]) {
							const block = ensureToolCallBlock(toolCall);
							if (!block.id && toolCall.id) {
								block.id = toolCall.id;
								toolCallBlocksById.set(toolCall.id, block);
							}
							const name = toolCall.function?.name ?? toolCall.custom?.name;
							if (!block.name && name) {
								block.name = name;
							}
							const thoughtSignature = toolCall.provider_specific_fields?.thought_signature;
							const googleThoughtSignature = toolCall.extra_content?.google?.thought_signature;
							const legacy =
								typeof thoughtSignature === "string" && thoughtSignature ? thoughtSignature : undefined;
							const google =
								typeof googleThoughtSignature === "string" && googleThoughtSignature
									? googleThoughtSignature
									: undefined;
							if (legacy !== undefined || google !== undefined) {
								const previous = parseProxyGoogleThoughtSignature(block.thoughtSignature);
								const googleSignature = google ?? previous?.google;
								const providerSpecific =
									legacy ?? (previous ? previous.providerSpecific : block.thoughtSignature);
								if (googleSignature !== undefined) {
									block.thoughtSignature = JSON.stringify({
										openAICompletionsGoogleThoughtSignature: googleSignature,
										providerSpecific,
									});
								} else {
									block.thoughtSignature = providerSpecific;
								}
							}

							let delta = "";
							if (toolCall.function?.arguments) {
								delta = toolCall.function.arguments;
								block.partialArgs = (block.partialArgs ?? "") + toolCall.function.arguments;
								block.arguments = parseStreamingJson(block.partialArgs);
							} else if (toolCall.custom?.input) {
								const nextInput = getCustomToolCallInput(block) + toolCall.custom.input;
								delta = appendCustomToolCallInput(block, nextInput, false) ?? "";
							}
							if (deferMixedEvents) {
								const deltas = deferredToolCallDeltas.get(block) ?? [];
								deltas.push(delta);
								deferredToolCallDeltas.set(block, deltas);
							} else {
								stream.push({
									type: "toolcall_delta",
									contentIndex: getContentIndex(block),
									delta,
									partial: output,
								});
							}
						}
					}

					const reasoningDetails = (choice.delta as { reasoning_details?: unknown }).reasoning_details;
					if (Array.isArray(reasoningDetails)) {
						for (const detail of reasoningDetails) {
							if (!isOpenAIReasoningDetail(detail)) continue;
							const block = ensureThinkingBlock("");
							let preservedDetails = streamedReasoningDetails.get(block);
							if (!preservedDetails) {
								preservedDetails = [];
								streamedReasoningDetails.set(block, preservedDetails);
							}
							appendOpenAIReasoningDetail(preservedDetails, detail);
						}
					}
				}
			}

			if (deferMixedEvents) flushDeferredBlocks();
			else finishActiveBlock();
			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "aborted") {
				throw new Error("Request was aborted");
			}
			if (!hasFinishReason && !compat.supportsFinishReason) {
				output.stopReason = output.content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
			}
			if (output.stopReason === "error") {
				throw new Error(output.errorMessage || "Provider returned an error stop reason");
			}
			if ((compat.supportsFinishReason && !hasFinishReason) || output.stopReason === "pending") {
				throw new Error("Stream ended without finish_reason");
			}

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if (block.type === "thinking") {
					applyStreamedReasoningDetails(block);
				}
				delete (block as { index?: number }).index;
				// Streaming scratch buffers are only used during parsing; never persist them.
				delete (block as { partialArgs?: string }).partialArgs;
				delete (block as { customInput?: unknown }).customInput;
				delete (block as { streamIndex?: number }).streamIndex;
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			const providerDiagnostic = output.stopReason === "error" ? readProviderDiagnostic(error) : undefined;
			if (providerDiagnostic !== undefined) output.providerDiagnostic = providerDiagnostic;
			output.errorMessage = withGitHubCopilotFailureNote(
				formatGitHubCopilotToolLimitError(output, formatProviderError(normalizeProviderError(error))),
				model.provider,
				error,
			);
			// Some providers via OpenRouter give additional information in this field.
			// normalizeProviderError already stringifies the parsed body (error.error)
			// into errorMessage, so only append the raw metadata when it is not already
			// present to avoid double-printing it.
			const rawMetadata = getOpenRouterRawMetadata(error);
			if (rawMetadata && !output.errorMessage.includes(String(rawMetadata))) {
				output.errorMessage += `\n${rawMetadata}`;
			}
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

export const streamSimple: StreamFunction<"openai-completions", SimpleStreamOptions> = (
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	resolveOpenAIClientAuth(model.provider, options?.apiKey, options?.headers);

	const base = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		// Adapter-native callers may pass the richer OpenAI tool_choice shape; the
		// provider-neutral SimpleStreamOptions value is the fallback.
		toolChoice: (options as OpenAICompletionsOptions | undefined)?.toolChoice ?? options?.toolChoice,
	} satisfies OpenAICompletionsOptions;
	const compat = getCompat(model);
	const thinkingLevelMap = getThinkingLevelMap(model, compat);
	const thinkingModel = thinkingLevelMap === model.thinkingLevelMap ? model : { ...model, thinkingLevelMap };
	const clampedReasoning = options?.reasoning
		? clampThinkingLevel(thinkingModel, options.reasoning)
		: model.id.includes("gpt-6-astra")
			? "off"
			: undefined;
	// An explicitly mapped off value (for example an endpoint-advertised "none", senpi#2196) is how the
	// model turns reasoning off, so only a map without one keeps the Astra off -> low fallback.
	const hasMappedOff = typeof thinkingLevelMap?.off === "string";
	const normalizedReasoning =
		clampedReasoning === "off" && model.id.includes("gpt-6-astra") && !hasMappedOff ? "low" : clampedReasoning;
	const reasoningEffort =
		normalizedReasoning === "off"
			? undefined
			: normalizedReasoning === "max" && supportsMax(thinkingModel)
				? "max"
				: clampMaxForOpenAI(normalizedReasoning, supportsXhigh(thinkingModel));
	return stream(model, context, {
		...base,
		reasoningEffort,
		thinkingBudgets: options?.thinkingBudgets,
	} satisfies OpenAICompletionsOptions);
};

function createClient(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	apiKey: string,
	optionsHeaders?: ProviderHeaders,
	fetch?: typeof globalThis.fetch,
	sessionId?: string,
	compat: ResolvedOpenAICompletionsCompat = getCompat(model),
) {
	const headers: ProviderHeaders = { "User-Agent": getPiUserAgent(), ...model.headers };
	if (model.provider === "github-copilot") {
		const hasImages = hasCopilotVisionInput(context.messages);
		const copilotHeaders = buildCopilotDynamicHeaders({
			messages: context.messages,
			hasImages,
		});
		Object.assign(headers, copilotHeaders);
	}

	if (sessionId && compat.sendSessionAffinityHeaders) {
		if (compat.sessionAffinityFormat === "openrouter") {
			headers["x-session-id"] = sessionId;
		} else {
			if (compat.sessionAffinityFormat === "openai") {
				headers.session_id = sessionId;
			}
			headers["x-client-request-id"] = sessionId;
			headers["x-session-affinity"] = sessionId;
		}
	}

	// Merge options headers last so they can override defaults
	if (optionsHeaders) {
		Object.assign(headers, optionsHeaders);
	}

	return new OpenAI({
		apiKey,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch,
		defaultHeaders: headers,
	});
}

function buildParams(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options?: OpenAICompletionsOptions,
	compat: ResolvedOpenAICompletionsCompat = getCompat(model),
	cacheRetention: CacheRetention = resolveCacheRetention(
		options?.cacheRetention ?? model.cacheRetention,
		options?.env,
	),
	grammarToolInputProperties: ReadonlyMap<string, string> = createGrammarToolInputProperties(
		getDeclaredTools(context.messages),
		compat.supportsOpenAIGrammarTools,
	),
) {
	const transcriptTools = resolveTranscriptTools(
		context.messages,
		compat.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolAdditions === true,
	);
	const kimiDeferredTools = resolveKimiDeferredTools(context.messages, compat);
	const requestTools = transcriptTools.requestTools.filter((tool) => !kimiDeferredTools.has(tool.name));
	const messages = convertMessages(model, context, compat, {
		preserveThinking: options?.reasoningEffort !== undefined,
		grammarToolInputProperties,
	});
	const cacheControl = getCompatCacheControl(compat, cacheRetention);
	const thinkingLevelMap = getThinkingLevelMap(model, compat);

	const params: OpenAICompletionsRequestParams = {
		model: model.id,
		messages,
		stream: true,
		prompt_cache_key:
			cacheRetention !== "none" &&
			!(model.baseUrl.includes("api.openai.com") && model.cost.cacheWrite > 0) &&
			(model.baseUrl.includes("api.openai.com") ||
				(cacheRetention === "long" && compat.supportsLongCacheRetention) ||
				compat.supportsPromptCacheKey)
				? clampOpenAIPromptCacheKey(options?.sessionId)
				: undefined,
		prompt_cache_retention: cacheRetention === "long" && compat.supportsLongCacheRetention ? "24h" : undefined,
		session_id:
			compat.sendSessionAffinityHeaders && compat.sessionAffinityFormat === "openrouter" && cacheRetention !== "none"
				? options?.sessionId
				: undefined,
	};

	if (compat.supportsUsageInStreaming !== false) {
		params.stream_options = { include_usage: true };
	}

	if (compat.supportsStore) {
		params.store = false;
	}

	if (options?.maxTokens) {
		if (compat.maxTokensField === "max_tokens") {
			// Deprecated by OpenAI, but some OpenAI-compatible providers only accept max_tokens.
			params.max_tokens = options.maxTokens;
		} else {
			params.max_completion_tokens = options.maxTokens;
		}
	}

	if (options?.temperature !== undefined) {
		params.temperature = options.temperature;
	}

	if (requestTools.length > 0) {
		params.tools = convertTools(requestTools, compat);
		if (compat.zaiToolStream) {
			params.tool_stream = true;
		}
	} else if (hasToolHistory(context.messages)) {
		// Anthropic (via LiteLLM/proxy) requires tools param when conversation has tool_calls/tool_results
		params.tools = [];
	}

	if (cacheControl) {
		applyAnthropicCacheControl(messages, params.tools, cacheControl);
	}

	if (options?.toolChoice) {
		params.tool_choice = options.toolChoice;
	}

	if (compat.vllmPriority !== undefined) {
		(params as any).priority = compat.vllmPriority;
	}

	const thinkingTokenBudgetField = resolveThinkingTokenBudgetField(compat);
	const thinkingBudget = resolveClampedThinkingBudget(model, options, params);

	if (compat.thinkingFormat === "zai" && model.reasoning) {
		const isGlm53 = /(?:^|[/:-])glm-5\.3(?:-(?:flash|highspeed))?(?:$|[/.:_])/.test(model.id.toLowerCase());
		const zaiParams = params as Omit<typeof params, "reasoning_effort"> & {
			thinking?: { type: "enabled" | "disabled"; clear_thinking?: boolean };
			reasoning_effort?: string;
		};
		zaiParams.thinking =
			options?.reasoningEffort || isGlm53 ? { type: "enabled", clear_thinking: false } : { type: "disabled" };
		if (options?.reasoningEffort && compat.supportsReasoningEffort) {
			const effort = resolveReasoningEffort(thinkingLevelMap, options.reasoningEffort);
			if (effort !== undefined) {
				zaiParams.reasoning_effort = effort;
			}
		}
	} else if (compat.thinkingFormat === "qwen" && model.reasoning) {
		params.enable_thinking = !!options?.reasoningEffort;
		if (options?.reasoningEffort && compat.supportsReasoningEffort) {
			const effort = resolveReasoningEffort(thinkingLevelMap, options.reasoningEffort);
			if (effort !== undefined) {
				params.reasoning_effort = effort;
			}
		}
	} else if (compat.thinkingFormat === "qwen-chat-template" && model.reasoning) {
		params.chat_template_kwargs = {
			enable_thinking: !!options?.reasoningEffort,
			preserve_thinking: true,
		};
	} else if (compat.thinkingFormat === "chat-template" && model.reasoning) {
		const chatTemplateKwargs = buildChatTemplateValues(
			model,
			options,
			compat,
			compat.chatTemplateKwargs,
			thinkingBudget,
		);
		if (chatTemplateKwargs) {
			(params as any).chat_template_kwargs = chatTemplateKwargs;
		}
	} else if (compat.thinkingFormat === "baseten" && model.reasoning) {
		const basetenParams = params as Omit<typeof params, "reasoning_effort"> & {
			chat_template_args?: Record<string, ResolvedChatTemplateKwargValue>;
			reasoning_effort?: string;
		};
		const chatTemplateArgs = buildChatTemplateValues(
			model,
			options,
			compat,
			compat.chatTemplateArgs ?? {},
			thinkingBudget,
		);
		if (chatTemplateArgs) {
			basetenParams.chat_template_args = chatTemplateArgs;
		}
		if (compat.supportsReasoningEffort) {
			const requestedEffort = options?.reasoningEffort;
			const mappedEffort = requestedEffort ? thinkingLevelMap?.[requestedEffort] : thinkingLevelMap?.off;
			const effort = mappedEffort === undefined ? requestedEffort : mappedEffort;
			if (typeof effort === "string") {
				basetenParams.reasoning_effort = effort;
			}
		}
	} else if (compat.thinkingFormat === "deepseek" && model.reasoning) {
		if (options?.reasoningEffort) {
			params.thinking = { type: "enabled" };
			if (compat.supportsReasoningEffort) {
				const effort = resolveReasoningEffort(thinkingLevelMap, options.reasoningEffort);
				if (effort !== undefined) {
					params.reasoning_effort = effort;
				}
			}
		} else if (compat.supportsDisabledThinking !== false && thinkingLevelMap?.off !== null) {
			params.thinking = { type: "disabled" };
		}
	} else if (compat.thinkingFormat === "openrouter" && model.reasoning) {
		// OpenRouter normalizes reasoning across providers via a nested reasoning object.
		const openRouterParams = params as typeof params & { reasoning?: { effort?: string } };
		if (options?.reasoningEffort) {
			const effort = resolveReasoningEffort(thinkingLevelMap, options.reasoningEffort);
			if (effort !== undefined) {
				openRouterParams.reasoning = { effort };
			}
		} else if (thinkingLevelMap?.off !== null) {
			openRouterParams.reasoning = { effort: thinkingLevelMap?.off ?? "none" };
		}
	} else if (compat.thinkingFormat === "ant-ling" && model.reasoning && options?.reasoningEffort) {
		const effort = thinkingLevelMap?.[options.reasoningEffort];
		if (typeof effort === "string") {
			(params as typeof params & { reasoning?: { effort: string } }).reasoning = { effort };
		}
	} else if (compat.thinkingFormat === "together" && model.reasoning) {
		const togetherParams = params as Omit<typeof params, "reasoning_effort"> & {
			reasoning?: { enabled: boolean };
			reasoning_effort?: string;
		};
		togetherParams.reasoning = { enabled: !!options?.reasoningEffort };
		if (options?.reasoningEffort && compat.supportsReasoningEffort) {
			const effort = resolveReasoningEffort(thinkingLevelMap, options.reasoningEffort);
			if (effort !== undefined) {
				togetherParams.reasoning_effort = effort;
			}
		}
	} else if (compat.thinkingFormat === "string-thinking" && model.reasoning) {
		if (options?.reasoningEffort) {
			const effort = resolveReasoningEffort(thinkingLevelMap, options.reasoningEffort);
			if (effort !== undefined) {
				params.thinking = effort;
			}
		} else if (thinkingLevelMap?.off !== null) {
			params.thinking = thinkingLevelMap?.off ?? "none";
		}
	} else if (options?.reasoningEffort && model.reasoning && compat.supportsReasoningEffort) {
		// OpenAI-style reasoning_effort
		const effort = resolveReasoningEffort(thinkingLevelMap, options.reasoningEffort);
		if (effort !== undefined) {
			params.reasoning_effort = effort;
		}
	} else if (!options?.reasoningEffort && model.reasoning && compat.supportsReasoningEffort) {
		const offValue = thinkingLevelMap?.off;
		if (typeof offValue === "string") {
			params.reasoning_effort = offValue;
		}
	}

	// Cap reasoning with a top-level budget field. Independent of thinkingFormat: the
	// same server can serve zai, qwen or chat-template models. Reasoning and the answer
	// share max_tokens here, so an uncapped reasoning phase can consume the whole
	// response and leave no answer and no tool call.
	if (thinkingTokenBudgetField && thinkingBudget !== undefined) {
		Object.assign(params, { [thinkingTokenBudgetField]: thinkingBudget });
	}

	// OpenRouter provider routing preferences
	if (model.compat?.openRouterRouting) {
		params.provider = model.compat.openRouterRouting;
	}

	// Venice request options. Venice's schema is `additionalProperties: false`, so
	// this is the only sanctioned place to shape the object.
	if (model.compat?.veniceParameters) {
		params.venice_parameters = model.compat.veniceParameters;
	}

	// Vercel AI Gateway provider routing preferences
	if (model.compat?.vercelGatewayRouting) {
		const routing = model.compat.vercelGatewayRouting;
		if (routing.only || routing.order) {
			const gatewayOptions: Record<string, string[]> = {};
			if (routing.only) gatewayOptions.only = routing.only;
			if (routing.order) gatewayOptions.order = routing.order;
			params.providerOptions = { gateway: gatewayOptions };
		}
	}

	applyExtraBody(params, options?.extraBody, OPENAI_COMPLETIONS_RESERVED_BODY_KEYS);

	// Last so custom keys override the named request fields. Per-request keys override model defaults.
	Object.assign(params, model.samplingParams, options?.samplingParams);

	return params;
}

function resolveThinkingTokenBudgetField(
	compat: Pick<OpenAICompletionsCompat, "thinkingTokenBudgetField" | "supportsThinkingTokenBudget">,
): ThinkingTokenBudgetField | undefined {
	if (compat.thinkingTokenBudgetField) return compat.thinkingTokenBudgetField;
	if (compat.supportsThinkingTokenBudget) return "thinking_token_budget";
	return undefined;
}

function resolveClampedThinkingBudget(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
	params: { max_tokens?: number | null; max_completion_tokens?: number | null },
): number | undefined {
	if (!options?.reasoningEffort || !model.reasoning) return undefined;
	const ceiling = params.max_tokens ?? params.max_completion_tokens ?? model.maxTokens;
	const budget = clampThinkingBudgetToAnswerRoom(
		thinkingBudgetForLevel(options.reasoningEffort, options.thinkingBudgets),
		ceiling,
	);
	return budget > 0 ? budget : undefined;
}

function buildChatTemplateValues(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
	compat: ResolvedOpenAICompletionsCompat,
	values: Record<string, ChatTemplateKwargValue>,
	thinkingBudget?: number,
): Record<string, ResolvedChatTemplateKwargValue> | undefined {
	const resolvedValues: Record<string, ResolvedChatTemplateKwargValue> = {};

	for (const [key, value] of Object.entries(values)) {
		const resolved = resolveChatTemplateKwargValue(model, options, compat, value, thinkingBudget);
		if (resolved !== undefined) {
			resolvedValues[key] = resolved;
		}
	}

	return Object.keys(resolvedValues).length > 0 ? resolvedValues : undefined;
}

function resolveChatTemplateKwargValue(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions | undefined,
	compat: ResolvedOpenAICompletionsCompat,
	value: ChatTemplateKwargValue,
	thinkingBudget?: number,
): ResolvedChatTemplateKwargValue | undefined {
	if (typeof value !== "object" || value === null) {
		return value;
	}

	const reasoningEffort = options?.reasoningEffort;
	if (!reasoningEffort && value.omitWhenOff) {
		return undefined;
	}
	if (value.$var === "thinking.enabled") {
		return !!reasoningEffort;
	}
	if (value.$var === "thinking.budget") {
		return thinkingBudget;
	}

	const thinkingLevelMap = getThinkingLevelMap(model, compat);
	const mappedValue = reasoningEffort ? thinkingLevelMap?.[reasoningEffort] : thinkingLevelMap?.off;
	return mappedValue === undefined ? reasoningEffort : typeof mappedValue === "string" ? mappedValue : undefined;
}

function getCompatCacheControl(
	compat: ResolvedOpenAICompletionsCompat,
	cacheRetention: CacheRetention,
): OpenAICompatCacheControl | undefined {
	if (compat.cacheControlFormat !== "anthropic" || cacheRetention === "none") {
		return undefined;
	}

	const ttl = cacheRetention === "long" && compat.supportsLongCacheRetention ? "1h" : undefined;
	return { type: "ephemeral", ...(ttl ? { ttl } : {}) };
}

function applyAnthropicCacheControl(
	messages: ChatCompletionMessageParam[],
	tools: OpenAI.Chat.Completions.ChatCompletionTool[] | undefined,
	cacheControl: OpenAICompatCacheControl,
): void {
	addCacheControlToSystemPrompt(messages, cacheControl);
	addCacheControlToLastTool(tools, cacheControl);
	addCacheControlToLastConversationMessage(messages, cacheControl);
}

function addCacheControlToSystemPrompt(
	messages: ChatCompletionMessageParam[],
	cacheControl: OpenAICompatCacheControl,
): void {
	for (const message of messages) {
		if (message.role === "system" || message.role === "developer") {
			addCacheControlToInstructionMessage(message, cacheControl);
			return;
		}
	}
}

function addCacheControlToLastConversationMessage(
	messages: ChatCompletionMessageParam[],
	cacheControl: OpenAICompatCacheControl,
): void {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "user" || message.role === "assistant" || message.role === "tool") {
			if (addCacheControlToMessage(message, cacheControl)) {
				return;
			}
		}
	}
}

function addCacheControlToLastTool(
	tools: OpenAI.Chat.Completions.ChatCompletionTool[] | undefined,
	cacheControl: OpenAICompatCacheControl,
): void {
	if (!tools || tools.length === 0) {
		return;
	}

	const lastTool = tools[tools.length - 1] as ChatCompletionToolWithCacheControl;
	lastTool.cache_control = cacheControl;
}

function addCacheControlToInstructionMessage(
	message: ChatCompletionInstructionMessageParam,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	return addCacheControlToTextContent(message, cacheControl);
}

function addCacheControlToMessage(
	message: ChatCompletionMessageParam,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	if (message.role === "user" || message.role === "assistant" || message.role === "tool") {
		return addCacheControlToTextContent(message, cacheControl);
	}
	return false;
}

function addCacheControlToTextContent(
	message:
		| ChatCompletionInstructionMessageParam
		| ChatCompletionAssistantMessageParam
		| ChatCompletionToolMessageParam
		| Extract<ChatCompletionMessageParam, { role: "user" }>,
	cacheControl: OpenAICompatCacheControl,
): boolean {
	const content = message.content;
	if (typeof content === "string") {
		if (content.length === 0) {
			return false;
		}
		message.content = [
			{
				type: "text",
				text: content,
				cache_control: cacheControl,
			},
		] as ChatCompletionTextPartWithCacheControl[];
		return true;
	}

	if (!Array.isArray(content)) {
		return false;
	}

	for (let i = content.length - 1; i >= 0; i--) {
		const part = content[i];
		if (part?.type === "text") {
			const textPart = part as ChatCompletionTextPartWithCacheControl;
			textPart.cache_control = cacheControl;
			return true;
		}
	}

	return false;
}

function appendUserMessage(
	params: ChatCompletionMessageParam[],
	content: string | ChatCompletionContentPart[],
	mergeAdjacentUserMessages: boolean,
): void {
	const previous = params[params.length - 1];
	if (!mergeAdjacentUserMessages || previous?.role !== "user") {
		params.push({ role: "user", content });
		return;
	}

	const previousContent: ChatCompletionContentPart[] =
		typeof previous.content === "string" ? [{ type: "text", text: previous.content }] : previous.content;
	const currentContent: ChatCompletionContentPart[] =
		typeof content === "string" ? [{ type: "text", text: content }] : content;
	previous.content = [...previousContent, ...currentContent];
}

export function convertMessages(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	compat: ResolvedOpenAICompletionsCompat,
	options: ConvertCompletionsMessagesOptions = {},
): ChatCompletionMessageParam[] {
	const normalizedContext = resolveTranscript(context, compat.supportsMidConvoSystemMessages);
	const params: ChatCompletionMessageParam[] = [];

	const normalizeToolCallId = (id: string): string => {
		// Handle pipe-separated IDs from OpenAI Responses API
		// Format: {call_id}|{id} where {id} can be 400+ chars with special chars (+, /, =)
		// These come from providers like github-copilot, openai-codex, opencode
		// Extract just the call_id part and normalize it
		// Multiple tool calls in the same turn can share call_id but differ by item_id.
		// Preserve item-level uniqueness when replaying into Chat Completions, which
		// requires distinct tool call ids.
		if (id.includes("|")) {
			// Sanitize to allowed chars and truncate to 40 chars (OpenAI limit)
			const separatorIndex = id.indexOf("|");
			const callId = id.slice(0, separatorIndex).replace(/[^a-zA-Z0-9_-]/g, "_");
			const itemId = id.slice(separatorIndex + 1).replace(/[^a-zA-Z0-9_-]/g, "_");
			const combinedId = itemId.length > 0 ? `${callId}_${itemId}` : callId;
			if (combinedId.length <= 40) {
				return combinedId;
			}
			const hash = shortHash(id).slice(0, 8);
			const prefix = callId.slice(0, Math.max(1, 40 - hash.length - 1));
			return `${prefix}_${hash}`;
		}

		const sanitizedId = id.replace(/[^a-zA-Z0-9_-]/g, "_") || "tool_call";
		if (sanitizedId === id && sanitizedId.length <= 40) return id;

		const hash = shortHash(id).slice(0, 8);
		const prefix = sanitizedId.slice(0, Math.max(1, 40 - hash.length - 1));
		return `${prefix}_${hash}`;
	};

	const transformedMessages = transformMessages(normalizedContext.messages, model, (id) => normalizeToolCallId(id), {
		preserveThinking: options.preserveThinking,
		normalizeSameModelToolCallIds: true,
	});
	const mergeAdjacentUserMessages = !model.baseUrl.includes("api.openai.com");
	const transcriptTools = resolveTranscriptTools(
		normalizedContext.messages,
		compat.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolAdditions === true,
	);
	const kimiDeferredTools = resolveKimiDeferredTools(normalizedContext.messages, compat);
	// One ledger for both in-place loading paths: transcript system messages and `addedToolNames`.
	const loadedToolNames = new Set<string>();
	const instructionRole = model.reasoning && compat.supportsDeveloperRole ? "developer" : "system";

	let lastRole: string | null = null;

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];
		// Some providers don't allow user messages directly after tool results
		// Insert a synthetic assistant message to bridge the gap
		if (compat.requiresAssistantAfterToolResult && lastRole === "toolResult" && msg.role === "user") {
			params.push({
				role: "assistant",
				content: "I have processed the tool results.",
			});
		}

		if (msg.role === "system") {
			const addedTools =
				i > 0 && transcriptTools.anchorsAdditions
					? (msg.toolsAdded ?? []).filter((tool) => !loadedToolNames.has(tool.name))
					: [];
			for (const tool of addedTools) loadedToolNames.add(tool.name);
			if (addedTools.length > 0) {
				const kimiToolMessage: KimiToolSystemMessageParam = {
					role: "system",
					tools: convertTools(addedTools, compat),
				};
				params.push(kimiToolMessage as unknown as ChatCompletionMessageParam);
			}
			const text = i === 0 ? getSystemMessageText(msg) : renderSystemMessageUpdate(msg);
			if (text.length > 0) {
				params.push({ role: instructionRole, content: sanitizeSurrogates(text) });
			}
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				appendUserMessage(params, sanitizeSurrogates(msg.content), mergeAdjacentUserMessages);
			} else {
				const content: ChatCompletionContentPart[] = msg.content
					.filter((item) => item.type !== "text" || item.text.length > 0)
					.map((item): ChatCompletionContentPart => {
						if (item.type === "text") {
							return {
								type: "text",
								text: sanitizeSurrogates(item.text),
							} satisfies ChatCompletionContentPartText;
						} else {
							return {
								type: "image_url",
								image_url: {
									url: `data:${item.mimeType};base64,${item.data}`,
								},
							} satisfies ChatCompletionContentPartImage;
						}
					});
				if (content.length === 0) continue;
				appendUserMessage(params, content, mergeAdjacentUserMessages);
			}
		} else if (msg.role === "assistant") {
			// Some providers don't accept null content, use empty string instead
			const assistantMsg: ChatCompletionAssistantMessageParamWithReasoning = {
				role: "assistant",
				content: compat.requiresAssistantAfterToolResult ? "" : null,
			};

			const assistantTextParts = msg.content
				.filter(isTextContentBlock)
				.filter((block) => block.text.trim().length > 0)
				.map(
					(block) =>
						({
							type: "text",
							text: sanitizeSurrogates(block.text),
						}) satisfies ChatCompletionContentPartText,
				);
			const assistantText = assistantTextParts.map((part) => part.text).join("");

			const thinkingBlocks = msg.content.filter(isThinkingContentBlock);
			const toolCalls = msg.content.filter(isToolCallBlock);
			const signedReasoningDetails = thinkingBlocks
				.map((block) => parseOpenAIReasoningDetails(block.thinkingSignature))
				.find((details) => details !== undefined);
			const legacyReasoningDetails = toolCalls
				.map((toolCall) => parseLegacyEncryptedReasoningDetail(toolCall.thoughtSignature))
				.filter((detail): detail is OpenAIEncryptedReasoningDetail => detail !== undefined);
			const preservedReasoningDetails =
				signedReasoningDetails ?? (legacyReasoningDetails.length > 0 ? legacyReasoningDetails : undefined);

			const nonEmptyThinkingBlocks = thinkingBlocks.filter((block) => block.thinking.trim().length > 0);
			if (nonEmptyThinkingBlocks.length > 0) {
				if (compat.requiresThinkingAsText) {
					// Convert thinking blocks to plain text (no tags to avoid model mimicking them)
					const thinkingText = nonEmptyThinkingBlocks
						.map((block) => sanitizeSurrogates(block.thinking))
						.join("\n\n");
					assistantMsg.content = [{ type: "text", text: thinkingText }, ...assistantTextParts];
				} else {
					// Always send assistant content as a plain string (OpenAI Chat Completions
					// API standard format). Sending as an array of {type:"text", text:"..."}
					// objects is non-standard and causes some models (e.g. DeepSeek V3.2 via
					// NVIDIA NIM) to mirror the content-block structure literally in their
					// output, producing recursive nesting like [{'type':'text','text':'[{...}]'}].
					if (assistantText.length > 0) {
						assistantMsg.content = assistantText;
					}

					// Use the signature from the first thinking block if available (for llama.cpp server + gpt-oss).
					// The slot is overloaded: it holds EITHER the name of the reasoning field to replay
					// ("reasoning", "reasoning_content", "reasoning_text") OR serialized `reasoning_details`,
					// which travel through `reasoning_details` below. Only a known field name may name a
					// property here — otherwise the assistant message grows a key whose NAME is the whole
					// serialized reasoning array, duplicating the reasoning into every later request.
					let signature = nonEmptyThinkingBlocks[0].thinkingSignature;
					if (model.provider === "opencode-go" && signature === "reasoning") {
						signature = "reasoning_content";
					}
					if (signature !== undefined && isOpenAICompletionsReasoningField(signature)) {
						Object.assign(assistantMsg, {
							[signature]: nonEmptyThinkingBlocks.map((block) => block.thinking).join("\n"),
						});
					}
				}
			} else if (assistantText.length > 0) {
				// Always send assistant content as a plain string (OpenAI Chat Completions
				// API standard format). Sending as an array of {type:"text", text:"..."}
				// objects is non-standard and causes some models (e.g. DeepSeek V3.2 via
				// NVIDIA NIM) to mirror the content-block structure literally in their
				// output, producing recursive nesting like [{'type':'text','text':'[{...}]'}].
				assistantMsg.content = assistantText;
			}

			if (toolCalls.length > 0) {
				assistantMsg.tool_calls = toolCalls.map((tc): ChatCompletionMessageToolCall => {
					const customInputProperty = options?.grammarToolInputProperties?.get(tc.name);
					if (customInputProperty !== undefined) {
						return withProviderThoughtSignature(
							{
								id: tc.id,
								type: "custom",
								custom: {
									name: tc.name,
									input: sanitizeSurrogates(getGrammarToolInput(tc.name, tc.arguments, customInputProperty)),
								},
							},
							tc.thoughtSignature,
						);
					}
					return withProviderThoughtSignature(
						{
							id: tc.id,
							type: "function",
							function: {
								name: tc.name,
								arguments: JSON.stringify(tc.arguments),
							},
						},
						tc.thoughtSignature,
					);
				});
			}
			if (preservedReasoningDetails) {
				assistantMsg.reasoning_details = toReplayableReasoningDetails(preservedReasoningDetails);
			}
			if (
				compat.requiresReasoningContentOnAssistantMessages &&
				model.reasoning &&
				assistantMsg.reasoning_content === undefined
			) {
				assistantMsg.reasoning_content = "";
			}
			// Skip assistant messages that have no content and no tool calls.
			// Some providers require "either content or tool_calls, but not none".
			// Other providers also don't accept empty assistant messages.
			// This handles aborted assistant responses that got no content.
			const content = assistantMsg.content;
			const hasContent =
				content !== null &&
				content !== undefined &&
				(typeof content === "string" ? content.length > 0 : content.length > 0);
			if (!hasContent && !assistantMsg.tool_calls) {
				continue;
			}
			params.push(assistantMsg);
		} else if (msg.role === "toolResult") {
			const imageBlocks: Array<{ type: "image_url"; image_url: { url: string } }> = [];
			const deferredTools: Tool[] = [];
			let j = i;

			for (; j < transformedMessages.length && transformedMessages[j].role === "toolResult"; j++) {
				const toolMsg = transformedMessages[j] as ToolResultMessage;

				// Extract text and image content
				const textResult = toolMsg.content
					.filter(isTextContentBlock)
					.map((block) => block.text)
					.join("\n");
				const hasImages = toolMsg.content.some((c) => c.type === "image");

				// Always send tool result with text (or placeholder if only images)
				const hasText = textResult.length > 0;
				const toolResultText = hasText ? textResult : hasImages ? "(see attached image)" : "(no tool output)";
				// Some providers require the 'name' field in tool results
				const toolResultMsg: ChatCompletionToolMessageParam = {
					role: "tool",
					content: sanitizeSurrogates(toolResultText),
					tool_call_id: toolMsg.toolCallId,
				};
				if (compat.requiresToolResultName && toolMsg.toolName) {
					Object.assign(toolResultMsg, { name: toolMsg.toolName });
				}
				params.push(toolResultMsg);

				for (const name of toolMsg.addedToolNames ?? []) {
					const tool = kimiDeferredTools.get(name);
					if (!tool || loadedToolNames.has(name)) continue;
					loadedToolNames.add(name);
					deferredTools.push(tool);
				}

				if (hasImages && model.input.includes("image")) {
					for (const block of toolMsg.content) {
						if (isImageContentBlock(block)) {
							imageBlocks.push({
								type: "image_url",
								image_url: {
									url: `data:${block.mimeType};base64,${block.data}`,
								},
							});
						}
					}
				}
			}

			i = j - 1;

			if (imageBlocks.length > 0) {
				if (compat.requiresAssistantAfterToolResult) {
					params.push({
						role: "assistant",
						content: "I have processed the tool results.",
					});
				}

				params.push({
					role: "user",
					content: [
						{
							type: "text",
							text: "Attached image(s) from tool result:",
						},
						...imageBlocks,
					],
				});
				lastRole = "user";
			} else {
				lastRole = "toolResult";
			}

			if (deferredTools.length > 0) {
				const kimiToolMessage: KimiToolSystemMessageParam = {
					role: "system",
					tools: convertTools(deferredTools, compat),
				};
				// Kimi accepts a system message with tools but omits the standard content field.
				params.push(kimiToolMessage as unknown as ChatCompletionMessageParam);
			}
			continue;
		}

		lastRole = msg.role;
	}

	return params;
}

function convertTools(
	tools: Tool[],
	compat: ResolvedOpenAICompletionsCompat,
): OpenAI.Chat.Completions.ChatCompletionTool[] {
	const strictByTool = tools.map((tool) =>
		tool.freeform || resolveGrammarConstrainedSampling(tool, compat.supportsOpenAIGrammarTools)
			? undefined
			: resolveJsonSchemaStrictSampling(tool, compat.supportsStrictMode !== false),
	);
	if (compat.mixedStrictTools === false) {
		const nonStrictTool = tools.find(
			(tool, index) =>
				!tool.freeform &&
				!resolveGrammarConstrainedSampling(tool, compat.supportsOpenAIGrammarTools) &&
				strictByTool[index] !== true,
		);
		if (nonStrictTool) {
			const requiredTool = tools.find(
				(tool) =>
					tool.constrainedSampling &&
					tool.constrainedSampling.type === "json_schema" &&
					tool.constrainedSampling.strict === "require",
			);
			if (requiredTool) {
				throw new Error(
					`Tool "${requiredTool.name}" requires JSON-schema constrained sampling, but tool "${nonStrictTool.name}" cannot be strict and this provider rejects mixed strict and non-strict tools.`,
				);
			}
			strictByTool.fill(undefined);
		}
	}
	return tools.map((tool, index) => {
		const grammar = resolveGrammarConstrainedSampling(tool, compat.supportsOpenAIGrammarTools);
		if (grammar) {
			return {
				type: "custom",
				custom: {
					name: tool.name,
					description: tool.description,
					format: {
						type: "grammar",
						grammar: {
							syntax: grammar.format,
							definition: grammar.definition,
						},
					},
				},
			};
		}
		if (tool.freeform) {
			throw new Error("Freeform tools cannot be sent to OpenAI Chat Completions; use Responses API");
		}

		const strict = strictByTool[index];
		const schemaParameters = getJsonSchemaToolParameters(tool, strict) as Record<string, unknown>;
		const normalizedParameters =
			compat.toolSchemaFlavor === "moonshot-mfjs"
				? normalizeToolParametersForMoonshot(schemaParameters)
				: normalizeToolParametersForOpenAICompat(schemaParameters);
		return {
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: normalizedParameters as FunctionParameters,
				// Only include strict if provider supports it. Some reject unknown fields.
				...(compat.supportsStrictMode !== false && { strict: strict ?? false }),
			},
		};
	});
}

function normalizeRequestToolSchemas(
	params: OpenAICompletionsRequestParams,
	compat: ResolvedOpenAICompletionsCompat,
): OpenAICompletionsRequestParams {
	if (!params.tools) return params;

	return {
		...params,
		tools: params.tools.map((tool) => {
			if (tool.type !== "function" || !tool.function.parameters) return tool;

			const parameters =
				compat.toolSchemaFlavor === "moonshot-mfjs"
					? normalizeToolParametersForMoonshot(tool.function.parameters)
					: normalizeToolParametersForOpenAICompat(tool.function.parameters);
			return {
				...tool,
				function: { ...tool.function, parameters },
			};
		}),
	};
}

function parseChunkUsage(
	rawUsage: {
		prompt_tokens?: number;
		completion_tokens?: number;
		cached_tokens?: number;
		prompt_cache_hit_tokens?: number;
		prompt_tokens_details?: {
			cached_tokens?: number;
			cache_write_tokens?: number;
			cache_creation_tokens?: number;
		};
		completion_tokens_details?: { reasoning_tokens?: number };
	},
	model: Model<"openai-completions">,
): AssistantMessage["usage"] {
	const promptTokens = rawUsage.prompt_tokens || 0;
	const cacheReadTokens =
		rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? rawUsage.cached_tokens ?? 0;
	const cacheWriteTokens =
		rawUsage.prompt_tokens_details?.cache_write_tokens ?? rawUsage.prompt_tokens_details?.cache_creation_tokens ?? 0;

	// Follow documented OpenAI/OpenRouter semantics: cached_tokens is cache-read
	// tokens (hits). Providers disagree on placement: OpenAI/OpenRouter use
	// prompt_tokens_details.cached_tokens, DeepSeek uses prompt_cache_hit_tokens,
	// and Kimi documents top-level usage.cached_tokens on the final usage chunk.
	// OpenAI platform reports cache_write_tokens; some compatible gateways report
	// the same write count as cache_creation_tokens. Prefer cache_write_tokens
	// when present. OpenRouter-compatible providers can include cache_write_tokens
	// as a separate write count.
	// OpenRouter's own provider/tests affirm the separate mapping:
	// https://github.com/OpenRouterTeam/ai-sdk-provider/pull/409
	// Do not subtract writes from cached_tokens, otherwise spec-compliant
	// providers are under-reported. DS4 mirrors this contract too:
	// https://github.com/antirez/ds4/pull/29
	const input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
	// OpenAI completion_tokens already includes reasoning_tokens.
	const outputTokens = rawUsage.completion_tokens || 0;
	const reasoning = reportedCount(rawUsage.completion_tokens_details?.reasoning_tokens);
	const usage: AssistantMessage["usage"] = {
		input,
		output: outputTokens,
		cacheRead: cacheReadTokens,
		cacheWrite: cacheWriteTokens,
		...(reasoning === undefined ? {} : { reasoning }),
		totalTokens: input + outputTokens + cacheReadTokens + cacheWriteTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}

function mapStopReason(reason: ChatCompletionChunk.Choice["finish_reason"] | string): {
	stopReason: StopReason;
	errorMessage?: string;
} {
	if (reason === null) return { stopReason: "stop" };
	switch (reason) {
		case "stop":
		case "end":
			return { stopReason: "stop" };
		case "length":
			return { stopReason: "length" };
		case "function_call":
		case "tool_calls":
			return { stopReason: "toolUse" };
		case "content_filter":
			return { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" };
		case "network_error":
			return { stopReason: "error", errorMessage: "Provider finish_reason: network_error" };
		default:
			return {
				stopReason: "error",
				errorMessage: `Provider finish_reason: ${reason}`,
			};
	}
}
