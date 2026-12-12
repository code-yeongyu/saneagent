import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import type { AnthropicOptions } from "./api/anthropic-messages.ts";
import type { AzureOpenAIResponsesOptions } from "./api/azure-openai-responses.ts";
import type { BedrockOptions } from "./api/bedrock-converse-stream.ts";
import type { CursorAgentOptions } from "./api/cursor-agent/types.ts";
import type { DevinAgentOptions } from "./api/devin-agent/types.ts";
import type { GoogleOptions } from "./api/google-generative-ai.ts";
import type { GoogleInteractionsOptions } from "./api/google-interactions.ts";
import type { GoogleVertexOptions } from "./api/google-vertex.ts";
import type { MistralOptions } from "./api/mistral-conversations.ts";
import type { OpenAICodexResponsesOptions } from "./api/openai-codex-responses.ts";
import type { OpenAICompletionsOptions } from "./api/openai-completions.ts";
import type { OpenAIResponsesOptions } from "./api/openai-responses.ts";
import type { PiMessagesOptions } from "./api/pi-messages.ts";
import type { Model } from "./model.ts";
import type {
	OpenAIResponsesCompat as BaseOpenAIResponsesCompat,
	SessionAffinityFormat,
} from "./openai-responses-compat.ts";
import type { ProviderDiagnostic } from "./provider-diagnostic.ts";
import type { AssistantMessageDiagnostic } from "./utils/diagnostics.ts";
import type { AssistantMessageEventStream } from "./utils/event-stream.ts";

export type { Model } from "./model.ts";
export type { SessionAffinityFormat } from "./openai-responses-compat.ts";
export type OpenAIResponsesCompat = BaseOpenAIResponsesCompat & {
	/**
	 * The selected credential uses Sign in with ChatGPT plan usage on the public Responses API.
	 * Set per credential route, not by token prefix or provider id. Forces HTTP/SSE and SIWC
	 * request restrictions; deferred tools use additional_tools when supported, otherwise eager tools.
	 * Default: false. Never set for API keys or the ChatGPT backend/Codex route.
	 */
	siwc?: boolean;
	/**
	 * Exact native search type for a compatible Responses endpoint.
	 * OpenAI supports both names; xAI documents only web_search.
	 * https://developers.openai.com/api/docs/guides/tools-web-search
	 * https://docs.x.ai/developers/tools/web-search
	 */
	webSearchToolType?: "web_search" | "web_search_preview";
	/** Whether the model supports message-anchored `additional_tools` input items. Default: false. */
	supportsAdditionalTools?: boolean;
	/** Whether the exact model accepts developer or system messages after the conversation has started. When false, later system messages are folded into the leading system message. Default: false; the generated model catalog enables it for verified models. */
	supportsMidConvoSystemMessages?: boolean;
};
export type { AssistantMessageEventStream } from "./utils/event-stream.ts";

export type KnownApi =
	| "openai-completions"
	| "mistral-conversations"
	| "openai-responses"
	| "azure-openai-responses"
	| "openai-codex-responses"
	| "cursor-agent"
	| "devin-agent"
	| "anthropic-messages"
	| "bedrock-converse-stream"
	| "google-generative-ai"
	| "google-vertex"
	| "google-interactions"
	| "pi-messages";

export type Api = KnownApi | (string & {});

export type KnownImageApi = "openrouter-images" | "openai-images";

export type ImageApi = KnownImageApi | (string & {});

export type KnownClassifierApi = "typesafe-system-one" | "cloudflare-workers-ai-system-one";

export type ClassifierApi = KnownClassifierApi | (string & {});

export type KnownProvider =
	| "alibaba-token-plan"
	| "amazon-bedrock"
	| "ant-ling"
	| "anthropic"
	| "google"
	| "google-vertex"
	| "openai"
	| "azure-openai-responses"
	| "bai"
	// "openai-codex" is a legacy id for "chatgpt-subscription" (see legacy-provider-ids.ts);
	// the union keeps it so persisted refs still typecheck.
	| "openai-codex"
	| "chatgpt-subscription"
	| "ollama"
	| "cursor"
	| "radius"
	| "typesafe"
	| "nvidia"
	| "deepseek"
	| "github-copilot"
	| "xai"
	| "groq"
	| "cerebras"
	| "openrouter"
	| "vercel-ai-gateway"
	| "opengateway"
	| "zai"
	| "zai-coding-cn"
	| "mistral"
	| "minimax"
	| "minimax-cn"
	| "moonshotai"
	| "moonshotai-cn"
	| "huggingface"
	| "fireworks"
	| "together"
	| "baseten"
	| "opencode"
	| "opencode-go"
	| "kimi-coding"
	| "meta"
	| "cloudflare-workers-ai"
	| "cloudflare-ai-gateway"
	| "qwen-token-plan"
	| "qwen-token-plan-cn"
	| "qwen-token-plan-individual"
	| "xiaomi"
	| "xiaomi-token-plan-cn"
	| "xiaomi-token-plan-ams"
	| "xiaomi-token-plan-sgp"
	| "venice";
export type ProviderId = KnownProvider | string;

export type KnownImagesProvider = "openai" | "openrouter";

export type ImagesProviderId = KnownImagesProvider | string;

export type ToolChoice = "auto" | "none";
export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelThinkingLevel = "off" | ThinkingLevel;

/**
 * Provenance-bearing thinking selection. Distinct from the always-materialized
 * effective level: a selection exists only when the user (or a legacy variant
 * alias) explicitly chose a level. See .omo/plans/cursor-reasoning-levels.md §4.1.
 */
export interface ThinkingSelection {
	readonly level: ModelThinkingLevel;
	readonly source: "explicit" | "legacy-variant";
	/** Required when source is "legacy-variant": the exact allowlisted original variant id. */
	readonly legacyVariantId?: string;
}
export type ThinkingLevelMap = Partial<Record<ModelThinkingLevel, string | null>>;
export type ChatTemplateKwargValue =
	| string
	| number
	| boolean
	| null
	| {
			$var: "thinking.enabled" | "thinking.effort" | "thinking.budget";
			omitWhenOff?: boolean;
	  };

/** Top-level request field used to cap reasoning tokens on OpenAI-compatible servers. */
export type ThinkingTokenBudgetField = "thinking_token_budget" | "thinking_budget" | "thinking_budget_tokens";

/** Token budgets for each thinking level (token-based providers only) */
export interface ThinkingBudgets {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
	max?: number;
}

// Base options all providers share
export type CacheRetention = "none" | "short" | "long";

/**
 * Best-effort prompt cache lifetime in seconds for each retention tier a request can ask for.
 * A missing tier means the lifetime is unknown; pi does not warm such caches.
 */
export type ModelPromptCache = Partial<Record<Exclude<CacheRetention, "none">, number>>;

export type Transport = "sse" | "websocket" | "websocket-cached" | "auto";

/** Provider-scoped environment overrides. Values take precedence over process.env. */
export type ProviderEnv = Record<string, string>;
export type ProviderHeaders = Record<string, string | null>;
/** Effective model and fully transformed headers for a request payload hook. */
export type ProviderRequestMetadata = {
	model: Model<Api>;
	headers: ProviderHeaders;
};
export type FetchFunction = typeof globalThis.fetch;

export interface ProviderResponse {
	status: number;
	headers: Record<string, string>;
}

/** Authentication, HTTP transport, and lifecycle callbacks shared by provider requests. */
export interface ProviderRequestOptions<TModel = Model<Api>> {
	signal?: AbortSignal;
	/** Originating session working directory for subprocess-backed providers. */
	cwd?: string;
	/**
	 * Abort the request when the provider reports that a safety classifier
	 * declined the requested model and a substitute model served the turn
	 * instead (Anthropic `server-side-fallback-*` betas). The substitute's output
	 * is billed but was never requested, so aborting keeps model selection with
	 * the caller. Providers without server-side fallback ignore this.
	 * Default: undefined (honor the substituted response).
	 */
	abortServerSideFallback?: boolean;
	/** Explicit parent context for telemetry produced by this logical request. */
	telemetryContext?: TelemetryContext;
	apiKey?: string;
	/**
	 * Stable identity of the originating session for account-affinity providers,
	 * preserved across auxiliary calls that replace `sessionId` (for example
	 * compaction). Providers without account affinity ignore this.
	 */
	affinitySessionId?: string;
	/**
	 * The originating session's policy (`open_session.persona.grants`); absent is unrestricted. A subprocess-backed
	 * provider that loads instruction files, skills or prompt text of its own loads none the grants omit
	 * (`context.files`, `skills`, `extensions.prompt`). Other providers ignore it.
	 */
	sessionGrants?: readonly string[];
	/**
	 * Identifies whether the stream belongs to the main agent loop or an auxiliary request.
	 * An absent value must be treated as auxiliary as a fail-safe.
	 */
	streamKind?: "main" | "auxiliary";
	/**
	 * Optional fetch implementation for provider HTTP requests.
	 * Defaults to `globalThis.fetch`. Provider adapters that cannot inject a custom implementation may reject it.
	 * This does not affect WebSocket transports.
	 */
	fetch?: FetchFunction;
	/**
	 * Provider-scoped environment values. These take precedence over process.env for
	 * provider configuration such as regional settings, endpoint placeholders, and
	 * proxy variables.
	 */
	env?: ProviderEnv;
	/**
	 * Optional callback for inspecting or replacing provider payloads before sending.
	 * Return undefined to keep the payload unchanged.
	 */
	onPayload?: (
		payload: unknown,
		model: TModel,
		request?: ProviderRequestMetadata,
	) => unknown | undefined | Promise<unknown | undefined>;
	/**
	 * Optional callback invoked after an HTTP response is received.
	 */
	onResponse?: (response: ProviderResponse, model: TModel) => void | Promise<void>;
	/**
	 * Optional custom HTTP headers to include in API requests.
	 * Merged with provider defaults; caller values override default headers.
	 * On AWS Bedrock these are injected via a Smithy `build`-step middleware so
	 * they are covered by SigV4 signing; reserved headers (`x-amz-*`,
	 * `authorization`, `host`) are silently ignored to preserve SigV4 / bearer auth.
	 * A null value suppresses a provider/API default header with the same name.
	 */
	headers?: ProviderHeaders;
	/**
	 * HTTP request timeout in milliseconds for providers/SDKs that support it.
	 * For example, OpenAI and Anthropic SDK clients default to 10 minutes.
	 */
	timeoutMs?: number;
	/**
	 * Maximum retry attempts for providers/SDKs that support client-side retries.
	 * For example, OpenAI and Anthropic SDK clients default to 2.
	 */
	maxRetries?: number;
	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately
	 * with an error containing the requested delay, allowing higher-level retry logic
	 * to handle it with user visibility.
	 * Default: 60000 (60 seconds). Set to 0 to disable the cap.
	 */
	maxRetryDelayMs?: number;
}

export interface StreamOptions extends ProviderRequestOptions<Model<Api>> {
	/**
	 * Optional observer for each parsed provider stream event before Pi normalization.
	 * Event data is adapter-owned and must be treated as read-only.
	 * Adapter support is explicit; unsupported adapters do not invoke it.
	 */
	onProviderStreamEvent?: (data: unknown, model: Model<Api>) => void | Promise<void>;
	/**
	 * Called whenever the response body delivers bytes, keep-alives included (SSE `ping` events, `:` comments).
	 * Liveness only: it says the connection is alive, not that the model produced anything. Adapter support is
	 * explicit; unsupported adapters do not invoke it.
	 */
	onTransportActivity?: () => void;
	temperature?: number;
	/**
	 * Arbitrary sampling parameters merged into the request body as-is, after the named request
	 * fields, so keys here override them. Lets custom OpenAI-compatible servers (llama.cpp, vLLM,
	 * SGLang, ...) receive parameters pi does not model, e.g. `top_p`, `top_k`, `min_p`,
	 * `repetition_penalty`. Merged over `Model.samplingParams` per key. Only applied by
	 * OpenAI-compatible adapters (completions, responses, Azure responses); other APIs ignore it.
	 */
	samplingParams?: Record<string, unknown>;
	maxTokens?: number;
	/**
	 * Preferred transport for providers that support multiple transports.
	 * Providers that do not support this option ignore it.
	 */
	transport?: Transport;
	/**
	 * Prompt cache retention preference. Providers map this to their supported values.
	 * Default: "short".
	 */
	cacheRetention?: CacheRetention;
	/**
	 * Optional session identifier for providers that support session-based caching.
	 * Providers can use this to enable prompt caching, request routing, or other
	 * session-aware features. Ignored by providers that don't support it.
	 */
	sessionId?: string;
	/**
	 * Opaque, non-identifying routing key for the session. When set, Anthropic Messages sends it in
	 * the session-affinity header instead of `sessionId`, so a gateway keeps the session on one
	 * upstream account without learning the session id. Other providers ignore it.
	 */
	sessionAffinityKey?: string;
	/**
	 * Optional custom fields to merge into the outgoing provider request body.
	 * Applied before `onPayload` so `onPayload` can observe/override them.
	 * Provider-managed fields (e.g. `model`, `messages`, `stream`) are preserved
	 * and cannot be overridden to avoid breaking core request semantics.
	 */
	extraBody?: Record<string, unknown>;
	/**
	 * WebSocket connect timeout in milliseconds for providers that support
	 * WebSocket transports. This covers the connection/open handshake only;
	 * stream idleness after connection uses timeoutMs.
	 */
	websocketConnectTimeoutMs?: number;
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 * For example, Anthropic uses `user_id` for abuse tracking and rate limiting.
	 */
	metadata?: Record<string, unknown>;
}

export type ProviderStreamOptions = StreamOptions & Record<string, unknown>;

export interface DeferredFetchOptions extends ProviderRequestOptions<Model<Api>> {
	/**
	 * Maximum provider long-poll duration in milliseconds.
	 * Defaults to 0, which performs one status check.
	 */
	wait?: number;
}

/** Request options for best-effort deferred-response cancellation. */
export type DeferredCancelOptions = ProviderRequestOptions<Model<Api>>;

/**
 * Maps known APIs to their full provider-specific stream option types.
 * Type-only imports from API implementation modules are erased at emit, so
 * this is tree-shake safe.
 */
export interface ApiOptionsMap {
	"anthropic-messages": AnthropicOptions;
	"openai-completions": OpenAICompletionsOptions;
	"openai-responses": OpenAIResponsesOptions;
	"openai-codex-responses": OpenAICodexResponsesOptions;
	"cursor-agent": CursorAgentOptions;
	"devin-agent": DevinAgentOptions;
	"azure-openai-responses": AzureOpenAIResponsesOptions;
	"google-generative-ai": GoogleOptions;
	"google-vertex": GoogleVertexOptions;
	"google-interactions": GoogleInteractionsOptions;
	"mistral-conversations": MistralOptions;
	"bedrock-converse-stream": BedrockOptions;
	"pi-messages": PiMessagesOptions;
}

/**
 * Full stream options for an API. Known APIs resolve to their concrete option
 * type; custom API strings fall back to the generic shape.
 */
export type ApiStreamOptions<TApi extends Api> = TApi extends keyof ApiOptionsMap
	? ApiOptionsMap[TApi]
	: StreamOptions & Record<string, unknown>;

/**
 * The uniform stream contract of an API implementation module: every module
 * under `src/api/` exports `stream` and `streamSimple`; capable modules may also
 * export deferred-response methods. Lazy wrappers (`lazyApi()`) and provider
 * factories pass these around as values. This is the untyped dispatch shape;
 * per-API option typing lives on the implementation modules themselves and on
 * `Provider.stream()` via `ApiStreamOptions`.
 */
export interface ProviderStreams {
	stream(model: Model<Api>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream;
	streamSimple(
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream;
	fetchDeferred?(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: DeferredFetchOptions,
	): AssistantMessageEventStream;
	cancelDeferred?(model: Model<Api>, handle: DeferredHandle, options?: DeferredCancelOptions): Promise<void>;
}

/**
 * The uniform contract of an image-generation API implementation module:
 * every image API module under `src/api/` exports exactly `generateImages`,
 * so the module itself satisfies this interface. Lazy wrappers and
 * `createProvider({ images })` pass these around as values.
 */
export interface ProviderImages {
	generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ImagesOptions,
	): Promise<AssistantImages>;
}

/** The uniform contract implemented by classifier API modules. */
export interface ProviderClassifier {
	classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ClassifierOptions,
	): Promise<ClassifierResult>;
}

export interface ClassifierOptions extends ProviderRequestOptions<ClassifierModel<ClassifierApi>> {
	/**
	 * Divides the answer logits by this value before they are normalized into probabilities.
	 * Values above 1 soften the distribution; values below 1 sharpen it. Must be positive.
	 * APIs that cannot apply it ignore it.
	 */
	temperature?: number;
}

export interface ImagesOptions extends ProviderRequestOptions<ImageModel<ImageApi>> {
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 */
	metadata?: Record<string, unknown>;
}

export type ProviderImagesOptions = ImagesOptions & Record<string, unknown>;

export interface AnthropicAllowedFallbackModel {
	provider: ProviderId;
	model: string;
	cost: ModelCost;
}

export type AnthropicRefusalFallback = "default" | readonly { model: string }[];

// Unified options with reasoning passed to streamSimple() and completeSimple()
export interface SimpleStreamOptions extends StreamOptions {
	/** Provider-neutral tool selection for simple requests. When omitted, adapters use provider-specific behavior. */
	toolChoice?: ToolChoice;
	reasoning?: ThinkingLevel;
	/**
	 * Provenance-bearing thinking selection. Providers that need to distinguish
	 * an explicit user choice from the always-materialized effective level read
	 * this; `reasoning` remains the normalized effective level for everyone.
	 */
	thinkingSelection?: ThinkingSelection;
	/** Anthropic server-side fallback for eligible refusal stop reasons. Anthropic providers only. */
	refusalFallbacks?: AnthropicRefusalFallback;
	/** Ask a capable provider to return a durable handle and continue the request asynchronously. */
	deferred?: boolean | { window?: "15m" | "1h" | "24h" };
	/** Custom token budgets for thinking levels (token-based providers only) */
	thinkingBudgets?: ThinkingBudgets;
	/**
	 * Requested processing tier for providers that price and schedule by tier (OpenAI Responses and
	 * the ChatGPT Codex backend send it as `service_tier`). Adapters without the concept ignore it.
	 */
	serviceTier?: ServiceTierPreference;
}

/** Tier preferences a caller can express; providers map `"auto"` to their default lane. */
export type ServiceTierPreference = "auto" | "flex" | "priority" | "ultrafast";

// Generic StreamFunction with typed options.
//
// Contract:
// - Receives a normalized transcript: the system prompt and tools live in the
//   leading system message, never on the context itself.
// - Must return an AssistantMessageEventStream.
// - Direct streamSimple() calls may throw synchronously when request auth is
//   missing. Once a stream is returned, request/model/runtime failures should
//   be encoded in that stream.
// - Error termination must produce an AssistantMessage with stopReason
//   "error" or "aborted" and errorMessage, emitted via the stream protocol.
export type StreamFunction<TApi extends Api = Api, TOptions extends StreamOptions = StreamOptions> = (
	model: Model<TApi>,
	context: TranscriptContext,
	options?: TOptions,
) => AssistantMessageEventStream;

export type ImagesFunction<TOptions extends ImagesOptions = ImagesOptions> = (
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: TOptions,
) => Promise<AssistantImages>;

export type ClassifierFunction<TOptions extends ClassifierOptions = ClassifierOptions> = (
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: TOptions,
) => Promise<ClassifierResult>;

export interface TextSignatureV1 {
	v: 1;
	id: string;
	phase?: "commentary" | "final_answer";
}

export interface TextContent {
	type: "text";
	text: string;
	/**
	 * When set, this part is addressed to the model only: renderers and downstream UIs omit it.
	 * Absent means visible to everyone. Provider adapters send the text unchanged.
	 */
	audience?: "model";
	textSignature?: string; // e.g., for OpenAI responses, message metadata (legacy id string or TextSignatureV1 JSON)
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	/** Epoch ms, stamped by the agent loop at stream-event receipt, best-effort. */
	startedAt?: number;
	/** Epoch ms, stamped by the agent loop at stream-event receipt, best-effort. */
	endedAt?: number;
	thinkingSignature?: string; // e.g., for OpenAI responses, the reasoning item ID
	/** When true, the thinking content was redacted by safety filters. The opaque
	 *  encrypted payload is stored in `thinkingSignature` so it can be passed back
	 *  to the API for multi-turn continuity. */
	redacted?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string; // base64 encoded image data
	mimeType: string; // e.g., "image/jpeg", "image/png". Video payloads (e.g. "video/mp4") ride this
	// same block for models that declare the "video" input modality; use isVideoMimeType() to branch.
}

/** True when an ImageContent block actually carries video data (e.g. "video/mp4"). */
export function isVideoMimeType(mimeType: string): boolean {
	return mimeType.toLowerCase().startsWith("video/");
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: JsonObject;
	/** Set by text tool-call middleware when a truncated call could not be recovered. Carriers of `incomplete` MUST NOT be executed. */
	incomplete?: true;
	/** Error explaining why an incomplete tool call could not be recovered. */
	errorMessage?: string;
	thoughtSignature?: string; // Google-specific: opaque signature for reusing thought context
	/** OpenAI Responses namespace for calls to dynamically loaded or namespaced tools. */
	namespace?: string;
}

/**
 * Provider-emitted content block whose semantics are owned by the originating
 * provider. Surfaces server-side tool invocations (web_search), server-side
 * tool results (web_search_tool_result), code execution traces, grounding
 * metadata fragments, and any other vendor-specific block the core does not
 * normalize.
 *
 * `subtype` mirrors the provider's wire `type` discriminator (e.g.
 * "server_tool_use", "web_search_tool_result", "executableCode"). `raw` is
 * the verbatim wire payload — extensions interpret it per provider+subtype.
 *
 * The owning provider id lives on the parent `AssistantMessage.provider`, not
 * here, to avoid drift on replay.
 *
 * On replay across providers, `convertMessages` implementations MUST drop
 * these blocks (they are not portable). This mirrors the existing
 * `redacted_thinking` skip pattern.
 */
export interface ProviderNativeContent {
	type: "providerNative";
	subtype: string;
	raw: unknown;
}

export interface Usage {
	/**
	 * Latest request's context when billing covers multiple internal requests.
	 * Input includes cached reads and writes; output belongs to that request only.
	 * Null means no request measurement is available (estimate from the transcript).
	 * Absent preserves the legacy contract: the billing counters describe one request.
	 */
	contextUsage?: { readonly input: number; readonly output: number } | null;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Subset of `cacheWrite` written with 1h retention. Only Anthropic reports this split. */
	cacheWrite1h?: number;
	/**
	 * Reasoning/thinking tokens, when the provider reports them. This is a subset of
	 * `output`: `output` already includes these tokens. Set to a number (possibly 0) by
	 * providers that expose a reasoning breakdown; left undefined by providers that don't.
	 */
	reasoning?: number;
	/**
	 * The billed `output` includes reasoning the provider delivered only as a summary (senpi#3399):
	 * the summary streamed, but the reasoning itself ran before the first summary chunk. Stamped only
	 * by adapters that know the request's reasoning-display mode; consumers must not infer it from
	 * stream content.
	 */
	reasoningSummarized?: true;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	/** The model has no known price, so `cost` is not a real amount; consumers must not report it as $0. */
	costUnknown?: true;
}

/**
 * OpenAI Responses `prompt_cache_diagnostics`, returned when the request carried
 * `prompt_cache_options.comparison_response_id`. `type` is `cache_hit`, `cache_miss`
 * (with a provider `reason` such as `reasoning_effort_changed`) or `unavailable`.
 */
export interface PromptCacheDiagnostics {
	type: "cache_hit" | "cache_miss" | "unavailable" | (string & {});
	reason?: string;
	cacheMissedTokens?: number;
	comparisonReusableTokens?: number;
}

export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

type IsAny<T> = 0 extends 1 & T ? true : false;
type IsExactlyJsonValue<T> = [T] extends [JsonValue] ? ([JsonValue] extends [T] ? true : false) : false;
type IsJsonProperty<T> =
	IsAny<T> extends true
		? false
		: unknown extends T
			? false
			: [Exclude<T, undefined>] extends [never]
				? true
				: IsJsonCompatible<Exclude<T, undefined>>;
type InvalidJsonKeys<T extends object> = {
	[TKey in keyof T]-?: TKey extends string | number ? (IsJsonProperty<T[TKey]> extends true ? never : TKey) : TKey;
}[keyof T];
type IsJsonCompatible<T> =
	IsAny<T> extends true
		? false
		: unknown extends T
			? false
			: IsExactlyJsonValue<T> extends true
				? true
				: T extends null | boolean | number | string
					? true
					: T extends undefined
						? false
						: T extends readonly (infer TItem)[]
							? IsJsonCompatible<TItem>
							: T extends (...args: never[]) => unknown
								? false
								: T extends object
									? [InvalidJsonKeys<T>] extends [never]
										? true
										: false
									: false;

/** The JSON representation of a typed in-memory value. Optional object properties remain optional. */
export type JsonRepresentation<T> =
	IsAny<T> extends true
		? JsonValue
		: unknown extends T
			? JsonValue
			: [T] extends [JsonValue]
				? T
				: T extends readonly unknown[]
					? { [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>> }
					: T extends object
						? { [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>> }
						: never;

export interface DeferredHandle {
	provider: string;
	modelId: string;
	api: string;
	/** Provider token, such as a response id or batch id plus row id. */
	id: string;
	expiresAt?: number;
	pollAfterMs?: number;
	/** Provider conversion data required to reconstruct the final assistant message. */
	data?: JsonValue;
}

export type AssistantStopDetails = { type: "refusal"; explanation?: string } | { type: "sensitive" };

/**
 * System instructions and tool declarations at one point in the transcript.
 *
 * The leading system message is the system prompt. Later system messages change it:
 * `content` adds instructions from that point on, `sections` replace or remove named
 * prompt sections, and `toolsAdded`/`toolsRemoved` change the tool set. Replaying
 * every system message in order yields the current prompt and tools. Providers that
 * accept system messages mid-conversation send each one in place; other providers
 * rebuild the leading system message from the replayed state.
 */
export interface SystemMessage {
	role: "system";
	/** Instruction text. On the leading message this is the base prompt; later, additional instructions. */
	content: string | TextContent[];
	/**
	 * Named, ordered prompt sections rendered verbatim after `content`. The leading message
	 * declares them; later messages replace sections by name, and `null` removes one. Keep
	 * each section self-delimiting (a tag, a heading) so the model can relate an update to
	 * the original. Avoid integer-like names; JSON objects reorder those.
	 */
	sections?: Record<string, string | null>;
	/**
	 * Leading message only: the start of the rendered prompt that is the same across sessions in the same
	 * working directory. Providers with block-level prompt caching (Anthropic) send it as its own block
	 * holding the system cache breakpoint when the rendered prompt still starts with it, so another session
	 * reads it from cache even when the rest differs; a rewrite that no longer starts with it sends one block.
	 * Request-time only; rendered text is unchanged (senpi#4447).
	 */
	stablePrefix?: string;
	/** Complete definitions of tools that become available at this point. */
	toolsAdded?: Tool[];
	/** Tools that stop being available at this point. */
	toolsRemoved?: ToolReference[];
	timestamp: number; // Unix timestamp in milliseconds
}

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	timestamp: number; // Unix timestamp in milliseconds
}

/** A durable Responses configuration change projected into the message stream. */
export interface ConfigurationUpdateMessage {
	role: "configurationUpdate";
	content: (TextContent | ImageContent)[];
	effort: string;
	timestamp: number;
}

/**
 * When the agent loop asked for a response and when it streamed, as Unix timestamps in milliseconds (senpi#3879).
 * Stamped by the agent loop on the final message, so it is persisted with the session.
 */
export interface AssistantMessageTiming {
	/**
	 * Just before the stream function was called. A stream function that throws or never starts still gets it, so it
	 * marks the attempt, not proof that a request reached the provider. An empty-response recovery retry keeps the
	 * first attempt's value, so time to first token then spans the retries.
	 */
	requestedAt: number;
	/** First streamed text, thinking or tool-call delta. Absent when nothing streamed. */
	firstTokenAt?: number;
	/** Last streamed text, thinking or tool-call delta. Absent when nothing streamed. */
	lastTokenAt?: number;
	/** When the response settled: done, error or abort. */
	endedAt: number;
	/**
	 * Streamed generation time in milliseconds, by the TPS notice's rule (senpi#3393): first delta to last delta,
	 * or from the response's start when it reasoned before its first delta. Absent when nothing streamed. Stamped on
	 * aborted and failed responses too: a consumer computing a rate skips those, as the TPS notice does.
	 */
	generationMs?: number;
}

export interface AssistantMessage {
	role: "assistant";
	content: (TextContent | ThinkingContent | ToolCall | ProviderNativeContent)[];
	api: Api;
	provider: ProviderId;
	model: string;
	responseModel?: string; // Concrete model reported by the provider when different from the requested `model`
	responseId?: string; // Provider-specific response/message identifier when the upstream API exposes one
	/** Exact provider-native effort level used for this response. Absent for legacy or unmanaged responses. */
	providerThinkingLevel?: string;
	/** Pi thinking level the agent loop requested for this response. Absent outside the agent loop and for legacy responses. */
	thinkingLevel?: ModelThinkingLevel;
	diagnostics?: AssistantMessageDiagnostic[]; // Redacted provider/runtime diagnostics for failures and recoveries.
	/** Provider prompt-cache comparison against the previous response of the same model, when reported. */
	promptCacheDiagnostics?: PromptCacheDiagnostics;
	usage: Usage;
	stopReason: StopReason;
	stopDetails?: AssistantStopDetails;
	deferred?: DeferredHandle;
	errorMessage?: string;
	/**
	 * Redaction-safe cause: a provider limit, a model id its route does not serve (`model_config`,
	 * never retried or fallen back), or local account labels requiring sign-in.
	 */
	errorCause?:
		| { type: "usage_limit"; scope: "account" | "model" }
		| { type: "model_config"; model: string }
		| { type: "sign_in_required"; accountNames: readonly string[] };
	/** Structured provider failure family, minted only by a provider adapter from structured error metadata. */
	providerDiagnostic?: ProviderDiagnostic;
	/**
	 * Explicit owner of an abort: the provider retry watchdog, or the session's compaction, which stopped the turn to
	 * rebuild its context and continues the work afterwards (senpi#4172).
	 */
	abortSource?: "provider" | "compaction";
	/**
	 * Set when the run failed in local code (session bookkeeping, a local file) rather than in a provider request.
	 * No model produced the failure, so retry and model fallback must not act on it.
	 */
	failureSource?: "local";
	/**
	 * Set by the model runtime on a failed response when the same credential (provider, endpoint and key) served a
	 * response moments before: an `auth` failure then means the provider refused this request, not the key.
	 */
	credentialServedRecently?: true;
	rawStopReason?: string;
	/**
	 * Provider indication of whether the model explicitly ended its turn.
	 * Preserved for debugging and does not currently affect agent control flow.
	 */
	endTurn?: boolean;
	/**
	 * Request-only hint, never persisted: the history up to and including this message is a stable
	 * prefix, so adapters with explicit prompt-cache breakpoints mark it. Context reduction sets it on
	 * the last message its frontier leaves unchanged, so the next frontier step reads that prefix
	 * instead of re-writing it (senpi#3242).
	 */
	promptCacheBreakpoint?: true;

	/** Response timing stamped by the agent loop. Absent on older messages and on messages built outside the loop. */
	timing?: AssistantMessageTiming;
	timestamp: number; // Unix timestamp in milliseconds
}

/** A tool call that another tool made while it ran, for example from a codemode script. */
export interface NestedToolCallRecord {
	id: string;
	name: string;
	/** Omitted when over the size limits; `argumentsBytes` then gives their size. */
	arguments?: JsonObject;
	/** UTF-8 size of the arguments as JSON, set when `arguments` is omitted. */
	argumentsBytes?: number;
	/** `unfinished`: the call was still running when the calling tool finished. */
	status: "ok" | "error" | "unfinished";
	durationMs?: number;
	/** Stage times on instrumented sessions. A call blocked before execution spends all its time in preflight. */
	preflightMs?: number;
	executeMs?: number;
	afterMs?: number;
	slowestHandlers?: { hookName: "PreToolUse" | "PostToolUse"; extensionPath: string; durationMs: number }[];
	/** Error text, truncated. */
	error?: string;
}

/** Bounded record of the nested calls a tool made. Results are not recorded. */
export interface NestedToolCalls {
	calls: NestedToolCallRecord[];
	/** False when calls were dropped, arguments omitted, or calls had not finished. */
	complete: boolean;
}

export type ToolResultMessage<TDetails = JsonValue> =
	IsJsonCompatible<TDetails> extends true
		? {
				role: "toolResult";
				toolCallId: string;
				toolName: string;
				content: (TextContent | ImageContent)[]; // Supports text and images
				details?: JsonRepresentation<TDetails>;
				/** Usage from the tool execution itself, if available. Not part of main LLM context accounting. */
				usage?: Usage;
				/** Calls this tool made to other tools. Kept for the session record; not sent to the model. */
				nestedCalls?: NestedToolCalls;
				/**
				 * Names from `Context.tools` that became available after this result. Fork tool-search
				 * native deferred loading (tool_reference / tool_search / kimi) uses this as the load point.
				 */
				addedToolNames?: string[];
				isError: boolean;
				timestamp: number; // Unix timestamp in milliseconds
			}
		: never;

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage | ConfigurationUpdateMessage;

export type ImagesInputContent = TextContent | ImageContent;
export type ImagesOutputContent = TextContent | ImageContent;

export interface ImagesContext {
	input: ImagesInputContent[];
}

export type ImagesStopReason = "stop" | "error" | "aborted";

export interface AssistantImages {
	api: ImageApi;
	provider: ProviderId;
	model: string;
	output: ImagesOutputContent[];
	responseId?: string;
	usage?: Usage;
	/** Background the provider reports for the returned images; unset when it reports `auto` or nothing. */
	background?: "transparent" | "opaque";
	stopReason: ImagesStopReason;
	errorMessage?: string;
	/** Structured classification of a provider rejection (HTTP status, category); set only on `error`. */
	providerDiagnostic?: ProviderDiagnostic;
	timestamp: number; // Unix timestamp in milliseconds
}

export interface ClassifierChoiceQuestion {
	type: "choice";
	instructions: string;
	criteria: Record<string, string>;
}

export interface ClassifierScoreQuestion {
	type: "score";
	instructions: string;
	criteria: string[];
}

export interface ClassifierBoolQuestion {
	type: "bool";
	instructions: string;
	criteria: { true: string; false: string };
}

export type ClassifierQuestion = ClassifierChoiceQuestion | ClassifierScoreQuestion | ClassifierBoolQuestion;

export interface ClassifierContext {
	state: JsonObject;
	questions: Record<string, ClassifierQuestion>;
}

export interface ClassifierChoiceAnswer {
	type: "choice";
	choice: string;
	probabilities: Record<string, number>;
	confidence: number;
}

export interface ClassifierScoreAnswer {
	type: "score";
	score: number;
	confidence: number;
}

export interface ClassifierBoolAnswer {
	type: "bool";
	probability: number;
}

export type ClassifierAnswer = ClassifierChoiceAnswer | ClassifierScoreAnswer | ClassifierBoolAnswer;
export type ClassifierStopReason = "stop" | "error" | "aborted";

export interface ClassifierResult {
	api: ClassifierApi;
	provider: ProviderId;
	model: string;
	answers: Record<string, ClassifierAnswer>;
	/** Token usage and its cost at the model's catalog price, when the service reports token counts. */
	usage?: Usage;
	stopReason: ClassifierStopReason;
	errorMessage?: string;
	timestamp: number; // Unix timestamp in milliseconds
}

import type { TSchema } from "typebox";

export interface FreeformToolFormat {
	type: "grammar";
	syntax: "lark";
	definition: string;
}

/** OpenAI grammar variants for constrained sampling. */
export type GrammarFormat = "openai_lark" | "openai_regex";

export type GrammarVariants = Partial<Record<GrammarFormat, string>>;

/**
 * Optional provider-side constrained sampling configs for a tool.
 *
 * The `json_schema` value roughly maps to the concept of `strict` in APIs which is
 * implemented as json-schema constrained sampling by APIs. Grammar variants let
 * callers provide provider-specific encodings of the same intended language.
 */
export type ConstrainedSamplingConfig =
	| {
			type: "json_schema";
			strict: "prefer" | "require";
	  }
	| {
			type: "grammar";
			variants: GrammarVariants;
	  };
export interface Tool<TParameters extends TSchema = TSchema> {
	name: string;
	description: string;
	parameters: TParameters;
	freeform?: FreeformToolFormat;
	constrainedSampling?: false | ConstrainedSamplingConfig;
}

export interface ToolReference {
	name: string;
}

/**
 * Request input accepted by the public stream entry points (`Models.stream()`,
 * `streamSimple()`, ...). `systemPrompt` and `tools` are shorthand for a leading
 * system message; `normalizeContext()` folds them into one before the request
 * reaches a provider.
 */
export interface Context {
	systemPrompt?: string;
	/**
	 * Leading part of `systemPrompt` that is the same across sessions in the same working directory; the rest
	 * changes between sessions (memory, MCP instructions). Folded into the leading system message as
	 * `stablePrefix` when `systemPrompt` starts with it (senpi#4447).
	 */
	systemPromptStablePrefix?: string;
	messages: Message[];
	tools?: Tool[];
	/**
	 * Names from `tools` the model may call on this request; absent means every tool is callable.
	 * Set only for models that `supportsAllowedToolChoice` accepts (the compat flag on a native OpenAI API
	 * host): the adapter keeps `tools` byte-stable and restricts callability through `tool_choice`
	 * (senpi#2095, senpi#3080).
	 */
	activeToolNames?: string[];
}

declare const transcriptContextBrand: unique symbol;

/**
 * Normalized request context passed to providers and API implementations. The
 * prompt and tool declarations are carried by the transcript's system messages.
 * Only `normalizeContext()` produces this type, so a raw `Context` cannot reach
 * provider code by accident.
 */
export type TranscriptContext = {
	messages: Message[];
	/** Carried from `Context.activeToolNames` by `normalizeContext()` (senpi#2095); absent means every declared tool is callable. */
	activeToolNames?: string[];
	readonly [transcriptContextBrand]: true;
};

/**
 * Event protocol for AssistantMessageEventStream.
 *
 * Successful streams emit `start` before partial updates and terminate with
 * `done`. A stream may terminate directly with `error` when request setup fails
 * before generation starts; after `start`, failures also terminate with `error`.
 * Direct `streamSimple()` calls throw synchronously when request auth is missing.
 * Updates and `done` must never appear before `start`.
 *
 * `partial` is the shared live response-so-far helper, not an event-time
 * snapshot. Text and thinking blocks are empty when their `*_start` event is
 * emitted and grow only through their corresponding `*_delta` events until the
 * authoritative `*_end`. Redacted thinking may be complete at start and emit no
 * deltas. Tool-call arguments at `toolcall_start` are provider-specific;
 * `toolcall_delta` carries subsequent JSON updates.
 */
export type AssistantMessageEvent =
	| { type: "start"; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	/** Finalized - executable iff `incomplete !== true` on `toolCall`. */
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| {
			type: "done";
			reason: Extract<StopReason, "stop" | "length" | "toolUse" | "deferred">;
			message: AssistantMessage;
	  }
	| { type: "error"; reason: Extract<StopReason, "aborted" | "error">; error: AssistantMessage };

/**
 * Compatibility settings for OpenAI-compatible completions APIs.
 * Use this to override URL-based auto-detection for custom providers.
 */
export interface OpenAICompletionsCompat {
	/**
	 * In-turn web search support on this exact endpoint. OpenRouter and Moonshot
	 * have documented native defaults; Z.AI PAYG chat requires explicit opt-in
	 * because its coding-plan endpoint documents remote MCP search instead.
	 * https://openrouter.ai/docs/guides/features/server-tools/web-search
	 * https://platform.kimi.ai/docs/guide/use-web-search
	 * https://docs.z.ai/guides/tools/web-search
	 * https://docs.z.ai/devpack/mcp/search-mcp-server
	 */
	supportsWebSearch?: boolean;
	/** Whether the provider supports the `store` field. Default: auto-detected from URL. */
	supportsStore?: boolean;
	/** Whether the provider supports the `developer` role (vs `system`). Default: auto-detected from URL. */
	supportsDeveloperRole?: boolean;
	/**
	 * Whether to omit the `tools` field entirely when the request has no tools
	 * instead of sending `tools: []` when the conversation has tool history.
	 * Some OpenAI-compatible providers reject an empty tools array with HTTP 400
	 * ("`tools` must not be an empty array. Either provide at least one tool or
	 * omit the field entirely"). Default: auto-detected from URL — omit except
	 * for api.openai.com and Anthropic-backed models, which keep `tools: []`
	 * because the Anthropic side requires it when the history holds tool calls.
	 */
	omitEmptyTools?: boolean;
	/** Whether the provider supports `reasoning_effort`. Default: auto-detected from URL. */
	supportsReasoningEffort?: boolean;
	/** Whether the provider supports `stream_options: { include_usage: true }` for token usage in streaming responses. Default: true. */
	supportsUsageInStreaming?: boolean;
	/** Whether streamed responses include `finish_reason`. When false, pi infers `stop` or `toolUse` when the stream ends. Default: true. */
	supportsFinishReason?: boolean;
	/** Which field to use for max tokens. Default: auto-detected from URL. */
	maxTokensField?: "max_completion_tokens" | "max_tokens";
	/** Whether tool results require the `name` field. Default: auto-detected from URL. */
	requiresToolResultName?: boolean;
	/** Whether a user message after tool results requires an assistant message in between. Default: auto-detected from URL. */
	requiresAssistantAfterToolResult?: boolean;
	/** Whether thinking blocks must be converted to text blocks with <thinking> delimiters. Default: auto-detected from URL. */
	requiresThinkingAsText?: boolean;
	/** Whether all replayed assistant messages must include an empty reasoning_content field when reasoning is enabled. Default: auto-detected from URL. */
	requiresReasoningContentOnAssistantMessages?: boolean;
	/** Format for reasoning/thinking parameter. "openai" uses reasoning_effort, "openrouter" uses reasoning: { effort }, "deepseek" uses thinking: { type } plus reasoning_effort when supported, "together" uses reasoning: { enabled } plus reasoning_effort when supported, "baseten" uses configurable chat_template_args plus reasoning_effort when supported, "zai" uses thinking: { type }, "qwen" uses top-level enable_thinking: boolean, "qwen-chat-template" uses chat_template_kwargs.enable_thinking and preserve_thinking, "chat-template" uses configurable chat_template_kwargs, "string-thinking" uses top-level thinking: string, and "ant-ling" uses reasoning: { effort } only when the mapped effort is non-null. Default: "openai". */
	thinkingFormat?:
		| "openai"
		| "openrouter"
		| "deepseek"
		| "together"
		| "baseten"
		| "zai"
		| "qwen"
		| "chat-template"
		| "qwen-chat-template"
		| "string-thinking"
		| "ant-ling";
	/** Whether the provider accepts explicit disabled-thinking markers when thinking is off. Default: true. */
	supportsDisabledThinking?: boolean;
	/** Kwargs to send as `chat_template_kwargs` when `thinkingFormat` is `chat-template`. Use `{ "$var": "thinking.enabled" }`, `{ "$var": "thinking.effort" }`, or `{ "$var": "thinking.budget" }` for pi-controlled thinking values. */
	chatTemplateKwargs?: Record<string, ChatTemplateKwargValue>;
	/** Arguments to send as `chat_template_args` when `thinkingFormat` is `baseten`. Use `{ "$var": "thinking.enabled" }`, `{ "$var": "thinking.effort" }`, or `{ "$var": "thinking.budget" }` for pi-controlled thinking values. */
	chatTemplateArgs?: Record<string, ChatTemplateKwargValue>;
	/** OpenRouter-compatible routing preferences sent as the `provider` request field. */
	openRouterRouting?: OpenRouterRouting;
	/**
	 * Sent as the top-level `venice_parameters` request field on Venice models.
	 * Venice's request schema is `additionalProperties: false`, so the object
	 * can only be shaped here — user-supplied `extraBody` can still override it.
	 * `include_venice_system_prompt: false` stops Venice from prepending its
	 * own default system prompt ahead of the caller's.
	 */
	veniceParameters?: { include_venice_system_prompt?: boolean };
	/** Vercel AI Gateway routing preferences. Only used when baseUrl points to Vercel AI Gateway. */
	vercelGatewayRouting?: VercelGatewayRouting;
	/** Whether z.ai supports top-level `tool_stream: true` for streaming tool call deltas. Default: false. */
	zaiToolStream?: boolean;
	/**
	 * Top-level request field used to cap reasoning tokens from `thinkingBudgets`.
	 * Reasoning and the answer share `max_tokens` on these endpoints, so without a budget a
	 * reasoning-heavy turn can consume the whole response and emit no answer.
	 * `"thinking_token_budget"` is vLLM, `"thinking_budget"` is Qwen/DashScope/SGLang,
	 * `"thinking_budget_tokens"` is llama.cpp. Off by default; not set on the generated catalog.
	 */
	thinkingTokenBudgetField?: ThinkingTokenBudgetField;
	/** Alias for `thinkingTokenBudgetField: "thinking_token_budget"` (vLLM). Prefer `thinkingTokenBudgetField`. Default: false. */
	supportsThinkingTokenBudget?: boolean;
	/** Whether the provider supports OpenAI custom tools with Lark/regex grammar formats. When false, grammar-constrained tools fall back to normal function tools. Default: false; the generated model catalog enables it for capable models. */
	supportsOpenAIGrammarTools?: boolean;
	/** Whether the exact model accepts system or developer messages after the conversation has started. When false, later system messages are folded into the leading system message. Default: false; the generated model catalog enables it for verified models. */
	supportsMidConvoSystemMessages?: boolean;
	/** Whether system messages can introduce additional tools mid-conversation. Requires `supportsMidConvoSystemMessages`. Default: false; the generated model catalog enables it for capable models. */
	supportsMidConvoToolAdditions?: boolean;
	/** Whether the provider supports the `strict` field in tool definitions. Default: false; generated capable models enable it explicitly. */
	supportsStrictMode?: boolean;
	/** Whether function tools may mix strict and non-strict sampling in one request. Default: true. */
	mixedStrictTools?: boolean;
	/**
	 * Provider-specific JSON Schema flavor for tool parameters. `"moonshot-mfjs"`
	 * normalizes schemas for Moonshot / Kimi backends that enforce a stricter subset.
	 */
	toolSchemaFlavor?: "moonshot-mfjs";
	/**
	 * Tool call format for models that don't natively support tool calling.
	 * When set, the middleware will intercept tool calls and format them as text.
	 * Supported values: "hermes", "morph-xml", "xml" (deprecated alias for "morph-xml"), "yaml-xml", "gemma4-delimiter", "anthropic-xml", "antml", "kimi-xtml"
	 */
	toolCallFormat?: string;
	/** Cache control convention for prompt caching. "anthropic" applies Anthropic-style `cache_control` markers to the system prompt, last tool definition, and last user, assistant, or tool-result text content. */
	cacheControlFormat?: "anthropic";
	/** Whether to send session-affinity data from `options.sessionId`. Default: true for OpenRouter endpoints, false otherwise. */
	sendSessionAffinityHeaders?: boolean;
	/** Provider-specific deferred tool serialization mode (fork tool-search native loading). */
	deferredToolsMode?: "kimi";
	/** Session-affinity header format: `openai` sends `session_id`, `x-client-request-id`, and `x-session-affinity`; `openai-nosession` sends `x-client-request-id` and `x-session-affinity`; `openrouter` sends `x-session-id`. Does not affect the `prompt_cache_key` body param, which is governed by cache retention. Default: auto-detected. */
	sessionAffinityFormat?: SessionAffinityFormat;
	/** Whether the provider accepts the `prompt_cache_key` request field. Default: auto-detected. */
	supportsPromptCacheKey?: boolean;
	/** Whether the provider supports long prompt cache retention (`prompt_cache_retention: "24h"` or Anthropic-style `cache_control.ttl: "1h"`, depending on format). Default: true. */
	supportsLongCacheRetention?: boolean;
	/** Whether the provider accepts the `max_output_tokens` parameter. Some Codex-protocol gateways reject it. Default: true. */
	supportsMaxOutputTokens?: boolean;
	/**
	 * Whether the provider accepts a `tool_choice` that forces a tool (`required` or a named function).
	 * When false the forced choice is dropped before sending. Default: true; a provider that refuses one
	 * at runtime is remembered for the process after one retry without it.
	 */
	supportsForcedToolChoice?: boolean;
	/**
	 * vLLM scheduler priority sent as the top-level `priority` request field (lower values are
	 * handled earlier; server default 0). Only meaningful when vLLM runs with
	 * `--scheduling-policy priority`; useful for keeping background/batch work from stalling
	 * interactive sessions. Off by default; not set on the generated catalog.
	 */
	vllmPriority?: number;
}

/** Compatibility settings for Anthropic Messages-compatible APIs. */
export interface AnthropicMessagesCompat {
	/**
	 * Whether the provider accepts per-tool `eager_input_streaming`.
	 * When false, the Anthropic provider omits `tools[].eager_input_streaming`
	 * and sends the legacy `fine-grained-tool-streaming-2025-05-14` beta header
	 * for tool-enabled requests.
	 * Default: true.
	 */
	supportsEagerToolInputStreaming?: boolean;
	/** Whether the provider supports Anthropic long cache retention (`cache_control.ttl: "1h"`). Default: true. */
	supportsLongCacheRetention?: boolean;
	/**
	 * Whether to send the `x-session-affinity` header from `options.sessionId`
	 * when caching is enabled. Required for providers like Fireworks that use
	 * session affinity for prompt cache routing (requests to the same replica
	 * maximize cache hits).
	 * Default: false.
	 */
	sendSessionAffinityHeaders?: boolean;
	/** Session-affinity format. `"openrouter"` sends `x-session-id`; when unset, sends `x-session-affinity`. */
	sessionAffinityFormat?: "openrouter";
	/**
	 * Whether the provider supports Anthropic-style `cache_control` markers on
	 * tool definitions. When false, `cache_control` is omitted from tool params.
	 * Some Anthropic-compatible providers (e.g., Fireworks) do not support this
	 * field on tools and may reject or ignore it.
	 * Default: true.
	 */
	supportsCacheControlOnTools?: boolean;
	/**
	 * Whether the provider accepts `thinking: { type: "disabled" }` when
	 * extended thinking is off. Some Anthropic-compatible providers support
	 * thinking but reject Anthropic's explicit disabled marker.
	 * Default: true.
	 */
	supportsDisabledThinking?: boolean;
	/**
	 * Whether the model accepts the Anthropic `temperature` request field.
	 * Claude Opus 4.7+ rejects non-default temperature values.
	 * Default: true.
	 */
	supportsTemperature?: boolean;
	/** Whether the model accepts Anthropic `tool_choice`. Default: true. */
	supportsToolChoice?: boolean;
	/**
	 * Whether the model accepts forced Anthropic tool choices (`any` or a named
	 * tool). Default: true, except Claude Fable/Mythos models.
	 */
	supportsForcedToolChoice?: boolean;
	/**
	 * Whether to force adaptive thinking (`thinking.type: "adaptive"` plus
	 * `output_config.effort`) regardless of the model id. Built-in models that
	 * require adaptive thinking set this in generated metadata. Custom
	 * Anthropic-compatible providers can set this to `true` for any model whose
	 * upstream requires the adaptive format. Set to `false` to opt out on
	 * overridden built-in models and disable model id/name inference.
	 * Default: infer from adaptive Claude model ids/names when possible.
	 */
	forceAdaptiveThinking?: boolean;
	/** Whether to replay empty thinking signatures as `signature: ""` instead of converting thinking to text. Default: false. */
	allowEmptySignature?: boolean;
	/** Whether the provider supports Anthropic strict tool schemas. Default: false; generated Anthropic models enable it explicitly. */
	supportsStrictTools?: boolean;
	/** Whether the exact model transport supports effort-only system messages and thinking binding controls. Default: false. */
	supportsMidConvoEffort?: boolean;
	/** Whether the exact model accepts system-role messages inside the conversation. When false, later system messages are folded into the top-level system prompt. Default: false. */
	supportsMidConvoSystemMessages?: boolean;
	/** Whether the exact model accepts mid-conversation `tool_addition` and `tool_removal` blocks. Requires `supportsMidConvoSystemMessages`. Default: false. */
	supportsMidConvoToolChanges?: boolean;
	/**
	 * How to replay thinking blocks that have no usable Anthropic signature.
	 * `"text"` demotes them to text; `"empty-signature"` preserves Anthropic's
	 * thinking shape with `signature: ""`. Defaults to `"text"`; the legacy
	 * `allowEmptySignature` setting remains a compatibility alias for
	 * `"empty-signature"`.
	 */
	unsignedThinkingReplay?: "text" | "empty-signature";
	/**
	 * Model ids Anthropic accepts in `fallbacks` for server-side refusal fallback.
	 * When absent or empty, callers must omit `fallbacks`; Anthropic rejects the
	 * field for models with no permitted fallback targets.
	 */
	allowedFallbackModels?: Array<AnthropicAllowedFallbackModel | string>;
	/**
	 * Whether the provider supports deferred tools loaded by `tool_reference`
	 * blocks in tool results. Default: true for first-party Anthropic models
	 * except Haiku and models older than Claude 4.5; false for other providers.
	 */
	supportsToolReferences?: boolean;
	/**
	 * Whether the provider executes Anthropic server-side `web_search_*` native
	 * tools and accepts their `server_tool_use` / `web_search_tool_result`
	 * blocks on replay. Anthropic-compatible endpoints (e.g., kimi-coding) may
	 * run the search but reject the replayed server-tool blocks on the next
	 * request. When false, hook-injected `web_search_*` tools are stripped from
	 * the payload. Default: true only for the first-party Anthropic endpoint.
	 */
	supportsWebSearch?: boolean;
	/**
	 * Whether request bodies of 4096+ characters are sent with `Content-Encoding: gzip`. A refused encoding
	 * (415, a proxy's 400/403, or the origin failing to parse the body) is resent uncompressed once and that
	 * origin stays uncompressed for the process. Default: true only for the first-party Anthropic endpoint.
	 */
	supportsGzipRequestBody?: boolean;
}

/** Compatibility settings for Amazon Bedrock models. */
export interface BedrockCompat {
	/** Whether the model supports Bedrock strict tool schemas. Default: false. */
	supportsStrictMode?: boolean;
}

/** Compatibility settings for the Mistral chat API. */
export interface MistralConversationsCompat {
	/** Whether the exact model accepts system messages after the conversation has started. When false, later system messages are folded into the leading system message. Default: false. */
	supportsMidConvoSystemMessages?: boolean;
}

/**
 * OpenRouter provider routing preferences.
 * Controls which upstream providers OpenRouter routes requests to.
 * Sent as the `provider` field in the OpenRouter API request body.
 * @see https://openrouter.ai/docs/guides/routing/provider-selection
 */
export interface OpenRouterRouting {
	/** Whether to allow backup providers to serve requests. Default: true. */
	allow_fallbacks?: boolean;
	/** Whether to filter providers to only those that support all parameters in the request. Default: false. */
	require_parameters?: boolean;
	/** Data collection setting. "allow" (default): allow providers that may store/train on data. "deny": only use providers that don't collect user data. */
	data_collection?: "deny" | "allow";
	/** Whether to restrict routing to only ZDR (Zero Data Retention) endpoints. */
	zdr?: boolean;
	/** Whether to restrict routing to only models that allow text distillation. */
	enforce_distillable_text?: boolean;
	/** An ordered list of provider names/slugs to try in sequence, falling back to the next if unavailable. */
	order?: string[];
	/** List of provider names/slugs to exclusively allow for this request. */
	only?: string[];
	/** List of provider names/slugs to skip for this request. */
	ignore?: string[];
	/** A list of quantization levels to filter providers by (e.g., ["fp16", "bf16", "fp8", "fp6", "int8", "int4", "fp4", "fp32"]). */
	quantizations?: string[];
	/** Sorting strategy. Can be a string (e.g., "price", "throughput", "latency") or an object with `by` and `partition`. */
	sort?:
		| string
		| {
				/** The sorting metric: "price", "throughput", "latency". */
				by?: string;
				/** Partitioning strategy: "model" (default) or "none". */
				partition?: string | null;
		  };
	/** Maximum price per million tokens (USD). */
	max_price?: {
		/** Price per million prompt tokens. */
		prompt?: number | string;
		/** Price per million completion tokens. */
		completion?: number | string;
		/** Price per image. */
		image?: number | string;
		/** Price per audio unit. */
		audio?: number | string;
		/** Price per request. */
		request?: number | string;
	};
	/** Preferred minimum throughput (tokens/second). Can be a number (applies to p50) or an object with percentile-specific cutoffs. */
	preferred_min_throughput?:
		| number
		| {
				/** Minimum tokens/second at the 50th percentile. */
				p50?: number;
				/** Minimum tokens/second at the 75th percentile. */
				p75?: number;
				/** Minimum tokens/second at the 90th percentile. */
				p90?: number;
				/** Minimum tokens/second at the 99th percentile. */
				p99?: number;
		  };
	/** Preferred maximum latency (seconds). Can be a number (applies to p50) or an object with percentile-specific cutoffs. */
	preferred_max_latency?:
		| number
		| {
				/** Maximum latency in seconds at the 50th percentile. */
				p50?: number;
				/** Maximum latency in seconds at the 75th percentile. */
				p75?: number;
				/** Maximum latency in seconds at the 90th percentile. */
				p90?: number;
				/** Maximum latency in seconds at the 99th percentile. */
				p99?: number;
		  };
}

/**
 * Vercel AI Gateway routing preferences.
 * Controls which upstream providers the gateway routes requests to.
 * @see https://vercel.com/docs/ai-gateway/models-and-providers/provider-options
 */
export interface VercelGatewayRouting {
	/** List of provider slugs to exclusively use for this request (e.g., ["bedrock", "anthropic"]). */
	only?: string[];
	/** List of provider slugs to try in order (e.g., ["anthropic", "openai"]). */
	order?: string[];
}

export interface ModelCostRates {
	input: number; // $/million tokens
	output: number; // $/million tokens
	cacheRead: number; // $/million tokens
	cacheWrite: number; // $/million tokens
}

export interface ModelCostTier extends ModelCostRates {
	/** Use this tier for requests whose total input usage exceeds this token count. */
	inputTokensAbove: number;
}

export interface ModelCostCard extends ModelCostRates {
	/** Request-wide pricing tiers. The highest matching input threshold applies to the full request. */
	tiers?: ModelCostTier[];
}

export interface ModelCostEffectiveRate extends ModelCostCard {
	/** ISO 8601 UTC instant from which this card replaces the base card and every earlier dated card. */
	effectiveFrom: string;
}

export interface ModelCost extends ModelCostCard {
	/** Scheduled list-price changes, each billed for requests at or after its `effectiveFrom`. */
	effectiveRates?: ModelCostEffectiveRate[];
	/** No price is known for this model (rates are placeholders): usage on it reports `costUnknown`, not a $0 cost. */
	unknown?: true;
}

export interface ModelImageResizeOptions {
	maxWidth?: number;
	maxHeight?: number;
	/** Maximum base64-encoded payload size in bytes. */
	maxBytes?: number;
	jpegQuality?: number;
}

export interface ModelImageInputLimits {
	/** Cache-safe resize profile applied before a new image enters conversation history. */
	resize?: ModelImageResizeOptions;
	/** Maximum images accepted in one provider message. */
	maxPerMessage?: number;
	/** Maximum images accepted across one provider request. */
	maxPerRequest?: number;
}

export interface ModelInputLimits {
	/** Maximum serialized provider request size in bytes. */
	maxRequestBytes?: number;
	images?: ModelImageInputLimits;
}

/** Fields shared by every catalog entry, regardless of what you can do with it. */
export interface BaseModel<TApi extends string> {
	id: string;
	name: string;
	api: TApi;
	provider: ProviderId;
	baseUrl: string;
	/** `"video"` rides the image block for models that declare it (see `isVideoMimeType`). */
	input: ("text" | "image" | "video")[];
	/** Provider input limits and cache-safe preprocessing metadata. */
	inputLimits?: ModelInputLimits;
	cost: ModelCost;
	headers?: Record<string, string>;
}

export interface ImagesModelCost extends ModelCost {
	/** $/million image input tokens (reference and edit inputs). Falls back to `input` when absent. */
	imageInput?: number;
}

/** Image-generation model: usable with `generateImages()` only. */
export interface ImageModel<TApi extends ImageApi> extends BaseModel<TApi> {
	type: "image";
	/** Output modalities. Always includes `"image"`; `"text"` means the model can also return text blocks. */
	output: ("text" | "image")[];
	cost: ImagesModelCost;
}

/** Fork alias of {@link KnownImageApi}. */
export type KnownImagesApi = KnownImageApi;
/** Fork alias of {@link ImageApi}. */
export type ImagesApi = ImageApi;
/** Fork alias of {@link ImageModel}; entries must carry `type: "image"`. */
export type ImagesModel<TApi extends ImageApi = ImageApi> = ImageModel<TApi>;

/** Structured classifier model: usable with `classify()` only. */
export interface ClassifierModel<TApi extends ClassifierApi> extends BaseModel<TApi> {
	type: "classifier";
	contextWindow: number;
}

/** Model shape for each model type. */
export interface ModelTypeMap {
	chat: Model<Api>;
	image: ImageModel<ImageApi>;
	classifier: ClassifierModel<ClassifierApi>;
}

/** What a catalog entry is for. Decides which `Models` operation accepts it. */
export type ModelType = keyof ModelTypeMap;

/** Anything a provider can list. Narrow with `isModelType()`. */
export type AnyModel = ModelTypeMap[ModelType];
