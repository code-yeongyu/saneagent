export type { Static, TSchema } from "typebox";
export { Type } from "typebox";
// Core only, side-effect free: no generated catalogs, no provider factories,
// no api-registry, no OAuth implementations, no compat. Provider factories
// live under "@earendil-works/pi-ai/providers/*", API implementations under
// "@earendil-works/pi-ai/api/*", the old global API under
// "@earendil-works/pi-ai/compat".
export type { AnthropicEffort, AnthropicOptions, AnthropicThinkingDisplay } from "./api/anthropic-messages.ts";
export { sanitizeAnthropicToolPairs } from "./api/anthropic-tool-pairs.ts";
export type { AzureOpenAIResponsesOptions } from "./api/azure-openai-responses.ts";
export type { BedrockOptions, BedrockThinkingDisplay } from "./api/bedrock-converse-stream.ts";
export {
	measureCursorHistorySerializedBytes,
	measureCursorModelInputSerializedBytes,
} from "./api/cursor-agent/measure.ts";
export {
	composeShellCommand as composeCursorShellCommand,
	omitUndefinedArgs as omitUndefinedCursorArgs,
	piLimit as cursorPiLimit,
	piLsPath as cursorPiLsPath,
	piReadArgs as cursorPiReadArgs,
	piTimeout as cursorPiTimeout,
} from "./api/cursor-agent/pi-args.ts";
export type {
	CursorAgentOptions,
	CursorExecHandlerResult,
	CursorExecHandlers,
	CursorExecPairing,
	CursorMcpCall,
	CursorPiCall,
	CursorShellStreamCallbacks,
	CursorToolResultHandler,
} from "./api/cursor-agent/types.ts";
export type { GoogleOptions } from "./api/google-generative-ai.ts";
export type { GoogleApiThinkingLevel, ResolvedGoogleThinkingLevel } from "./api/google-shared.ts";
export type { GoogleVertexOptions } from "./api/google-vertex.ts";
export * from "./api/lazy.ts";
export {
	type AssistantProgress,
	type AssistantRecord,
	assistantEvents,
	assistantRecords,
	carryAssistantCapture,
	getAssistantCapture,
	isAssistantProgress,
	pushAssistantProgress,
	subscribeAssistantCapture,
} from "./utils/assistant-capture.ts";
export { SeedFrontierError, seedNextOffset } from "./utils/assistant-seed-frontier.ts";
export type { MistralOptions } from "./api/mistral-conversations.ts";
export type {
	ChatGptSubscriptionWebSocketDebugStats,
	OpenAICodexResponsesOptions,
} from "./api/openai-codex-responses.ts";
export type { OpenAICompletionsOptions } from "./api/openai-completions.ts";
export type { OpenAIResponsesOptions } from "./api/openai-responses.ts";
export { isOpenAIResponsesPromptCacheModel } from "./api/openai-responses-prompt-cache.ts";
export { convertResponsesMessages, ULTRAFAST_DOCUMENTED_MODEL_IDS } from "./api/openai-responses-shared.ts";
export type { PiMessagesEvent, PiMessagesOptions, PiMessagesRewriteImpact } from "./api/pi-messages.ts";
export {
	type WarmPromptCacheOptions,
	type WarmPromptCacheResult,
	type WarmPromptCacheUsage,
	warmPromptCache,
} from "./api/warm-prompt-cache.ts";
export { getApiProvider } from "./api-registry.ts";
export * from "./auth/context.ts";
export * from "./auth/credential-store.ts";
export * from "./auth/headers.ts";
export * from "./auth/helpers.ts";
export { type OAuthRefreshRequest, refreshOAuthCredential } from "./auth/oauth-refresh.ts";
export * from "./auth/types.ts";
export type { SecretStore } from "./auth/secret-store.ts";
export type {
	OAuthAuthInfo,
	OAuthDeviceCodeInfo,
	OAuthLoginCallbacks,
	OAuthPrompt,
	OAuthProviderId,
	OAuthSelectOption,
	OAuthSelectPrompt,
} from "./compat/extension-oauth-types.ts";
export {
	CONTEXT_PROVENANCE_FIELD,
	type ContextProvenance,
	contextProvenanceFingerprint,
	copyContextProvenance,
	getContextProvenance,
} from "./context-provenance.ts";
export * from "./cursor/catalog-grouping.ts";
export {
	CURSOR_MODEL_CAPABILITIES,
	type CursorCapabilityEvidence,
	type CursorLevelEncoding,
	type CursorLevelSpec,
	type CursorModelCapability,
	type CursorParameterId,
	type CursorVariantAlias,
	type CursorVariantParse,
	getCursorBaseIdForVariant,
	getCursorCapabilityForBase,
	getCursorVariantAlias,
} from "./cursor/model-capabilities.ts";
export {
	type CursorResolvedSelection,
	renderCursorCliModelString,
	resolveCursorSelectionDescriptor,
} from "./cursor/selection-descriptor.ts";
export * from "./endpoint-reasoning-efforts.ts";
export * from "./env-api-keys.ts";
export * from "./legacy-provider-ids.ts";
export { modelSupportsAssistantPrefill } from "./model.ts";
export * from "./model-cost.ts";
export * from "./models.ts";
export * from "./models-store.ts";
export { supportsAllowedToolChoice } from "./openai-responses-compat.ts";
export * from "./provider-diagnostic.ts";
export * from "./providers/faux.ts";
export * from "./session-resources.ts";
export {
	getProtocol,
	getToolCallFormat,
	hasKimiTextToolCallRecovery,
	isToolCallRecoveryStreamFailure,
	shouldRecoverTextToolCalls,
	transformContext,
	wrapStreamWithModelRecovery,
	wrapStreamWithToolCallMiddleware,
} from "./tool-call-middleware/index.ts";
export { createXtmlRecoveryStreamParser } from "./tool-call-middleware/protocols/kimi-xtml/recovery-stream.ts";
export { wrapStreamWithInvokeRecovery } from "./tool-call-middleware/recovery-stream-wrapper.ts";
export * from "./types.ts";
export * from "./utils/assistant-message-frame.ts";
export {
	type CursorExecResolvedCarrier,
	copyCursorExecResolved,
	isCursorExecResolved,
	kCursorExecResolved,
} from "./utils/block-symbols.ts";
export { extractChatGptSubscriptionAccountId } from "./utils/chatgpt-subscription-auth.ts";
export * from "./utils/diagnostics.ts";
export { dropFailedAssistantTurns } from "./utils/drop-failed-assistant-turns.ts";
export * from "./utils/empty-response-errors.ts";
export { estimateContextTokens } from "./utils/estimate.ts";
export * from "./utils/event-stream.ts";
export * from "./utils/json-parse.ts";
export * from "./utils/overflow.ts";
export * from "./utils/provider-error.ts";
export {
	isAnthropicApiBaseUrl,
	PROMPT_CACHE_TTL_LONG_SECONDS,
	PROMPT_CACHE_TTL_OPENAI_EXTENDED_SECONDS,
	PROMPT_CACHE_TTL_OPENAI_LONG_SECONDS,
	PROMPT_CACHE_TTL_SHORT_SECONDS,
	type PromptCacheLifetime,
	resolvePromptCacheLifetime,
	resolvePromptCacheTtlSeconds,
	supportsAnthropicCacheWarming,
} from "./utils/prompt-cache-ttl.ts";
export * from "./utils/provider-failure-description.ts";
export * from "./utils/retry.ts";
export * from "./utils/server-fallback-receipt.ts";
export * from "./utils/stop-details.ts";
export { contentText, getSystemMessageText, renderSystemMessageUpdate } from "./utils/text.ts";
export * from "./utils/tool-pair-repair.ts";
export { sendsTransportKeepAlives } from "./utils/transport-keep-alive-routes.ts";
export * from "./utils/transcript.ts";
export * from "./utils/typebox-helpers.ts";
export { uuidv7 } from "./utils/uuid.ts";
export * from "./utils/validation.ts";
export * from "./utils/visible-text.ts";
export { getWireIdentity, setWireIdentity } from "./wire-identity.ts";
