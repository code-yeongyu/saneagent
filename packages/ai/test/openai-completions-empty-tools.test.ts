import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getModel, streamSimple } from "../src/compat.ts";
import type { Model } from "../src/types.ts";
import { getOpenAICompletionsCompat } from "../src/utils/prompt-cache-ttl.ts";
import { catalogModel } from "./catalog-model.ts";
import { aiGatewayWorkersAiReasoningModel } from "./cloudflare-utils.ts";

// A conversation with tool history but no request tools: the side-query shape
// from code-yeongyu/oh-my-openagent#16137 (`/btw` after a tool-using turn).
function toolHistoryMessages(): Array<Record<string, unknown>> {
	return [
		{ role: "user", content: "use the tool", timestamp: Date.now() },
		{
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "t1",
					name: "noop",
					arguments: {},
				},
			],
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			api: "openai-completions",
			provider: "openai",
			model: "gpt-4o-mini",
			timestamp: Date.now(),
		},
		{
			role: "toolResult",
			toolCallId: "t1",
			toolName: "noop",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: Date.now(),
		},
	];
}

/** A Zhipu GLM reasoning model on its OpenAI-compatible endpoint (omo#16137). */
function glmModel(compat?: Model<"openai-completions">["compat"]): Model<"openai-completions"> {
	const { compat: _compat, ...baseModel } = catalogModel("openrouter", "openai-completions");
	return {
		...baseModel,
		id: "glm/glm-5.3",
		provider: "glm",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		reasoning: true,
		api: "openai-completions",
		...(compat ? { compat } : {}),
	} as Model<"openai-completions">;
}

// Empty tools arrays must NOT be serialized as `tools: []` — some OpenAI-compatible
// backends (e.g. DashScope / Aliyun Qwen via compatible-mode) reject the request with
// `"[] is too short - 'tools'"` (HTTP 400) when `--no-tools` produces an empty array.
// Regression for https://github.com/earendil-works/pi/issues/3649

const mockState = vi.hoisted(() => ({
	lastParams: undefined as unknown,
	lastClientOptions: undefined as unknown,
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		constructor(options: unknown) {
			mockState.lastClientOptions = options;
		}

		chat = {
			completions: {
				create: (params: unknown) => {
					mockState.lastParams = params;
					const stream = {
						async *[Symbol.asyncIterator]() {
							yield {
								choices: [{ delta: {}, finish_reason: "stop" }],
								usage: {
									prompt_tokens: 1,
									completion_tokens: 1,
									prompt_tokens_details: { cached_tokens: 0 },
									completion_tokens_details: { reasoning_tokens: 0 },
								},
							};
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => ({
						data: stream,
						response: { status: 200, headers: new Headers() },
					});
					return promise;
				},
			},
		};
	}

	return { default: FakeOpenAI };
});

describe("openai-completions empty tools handling", () => {
	beforeEach(() => {
		mockState.lastParams = undefined;
		mockState.lastClientOptions = undefined;
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("omits tools field when context.tools is an empty array", async () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
		const model = { ...baseModel, api: "openai-completions" } as const;

		await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
				tools: [],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { tools?: unknown };
		expect("tools" in (params as object)).toBe(false);
	});

	it("omits tools field when context.tools is undefined", async () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
		const model = { ...baseModel, api: "openai-completions" } as const;

		await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { tools?: unknown };
		expect("tools" in (params as object)).toBe(false);
	});

	it("sends default maxTokens", async () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
		const model = { ...baseModel, api: "openai-completions" } as const;

		await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { max_tokens?: number; max_completion_tokens?: number };
		expect(params.max_tokens).toBeUndefined();
		expect(params.max_completion_tokens).toBe(model.maxTokens);
	});

	it("sends explicit maxTokens", async () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
		const model = { ...baseModel, api: "openai-completions" } as const;

		await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			},
			{ apiKey: "test", maxTokens: 1234 },
		).result();

		const params = mockState.lastParams as { max_tokens?: number; max_completion_tokens?: number };
		expect(params.max_tokens).toBeUndefined();
		expect(params.max_completion_tokens).toBe(1234);
	});

	it("clamps default maxTokens to remaining context", async () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
		const model = { ...baseModel, api: "openai-completions", contextWindow: 10000, maxTokens: 8000 } as const;

		await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "x".repeat(8000), timestamp: Date.now() }],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { max_tokens?: number; max_completion_tokens?: number };
		expect(params.max_tokens).toBeUndefined();
		expect(params.max_completion_tokens).toBe(3904);
	});

	it("clamps explicit maxTokens to remaining context", async () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
		const model = { ...baseModel, api: "openai-completions", contextWindow: 10000, maxTokens: 8000 } as const;

		await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "x".repeat(8000), timestamp: Date.now() }],
			},
			{ apiKey: "test", maxTokens: 7000 },
		).result();

		const params = mockState.lastParams as { max_tokens?: number; max_completion_tokens?: number };
		expect(params.max_tokens).toBeUndefined();
		expect(params.max_completion_tokens).toBe(3904);
	});

	it("uses conservative OpenAI-compatible fields for Cloudflare AI Gateway /compat models", async () => {
		vi.stubEnv("CLOUDFLARE_API_KEY", "cf-token");
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account-id");
		vi.stubEnv("CLOUDFLARE_GATEWAY_ID", "gateway-id");
		const model = aiGatewayWorkersAiReasoningModel();

		await streamSimple(
			model,
			{
				systemPrompt: "You are helpful.",
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			},
			{ maxTokens: 1234, reasoning: "high" },
		).result();

		const params = mockState.lastParams as {
			messages: Array<{ role: string }>;
			max_tokens?: number;
			max_completion_tokens?: number;
			reasoning_effort?: string;
			store?: boolean;
		};
		expect(params.messages[0].role).toBe("system");
		expect(params.max_tokens).toBe(1234);
		expect(params.max_completion_tokens).toBeUndefined();
		expect(params.reasoning_effort).toBeUndefined();
		expect(params.store).toBeUndefined();

		const clientOptions = mockState.lastClientOptions as {
			baseURL?: string;
			defaultHeaders?: Record<string, unknown>;
		};
		expect(clientOptions.baseURL).toBe("https://gateway.ai.cloudflare.com/v1/account-id/gateway-id/compat");
		expect(clientOptions.defaultHeaders?.Authorization).toBeNull();
		expect(clientOptions.defaultHeaders?.["cf-aig-authorization"]).toBe("Bearer cf-token");
	});

	it("resolves Cloudflare AI Gateway base URL through provider auth", async () => {
		vi.stubEnv("CLOUDFLARE_API_KEY", "cf-token");
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account-id");
		vi.stubEnv("CLOUDFLARE_GATEWAY_ID", "gateway-id");
		const model = aiGatewayWorkersAiReasoningModel();

		await streamSimple(model, {
			messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
		}).result();

		const clientOptions = mockState.lastClientOptions as { baseURL?: string };
		expect(clientOptions.baseURL).toBe("https://gateway.ai.cloudflare.com/v1/account-id/gateway-id/compat");
	});

	it("preserves inline upstream Authorization for Cloudflare AI Gateway BYOK requests", async () => {
		vi.stubEnv("CLOUDFLARE_API_KEY", "cf-token");
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account-id");
		vi.stubEnv("CLOUDFLARE_GATEWAY_ID", "gateway-id");
		const model = getModel("cloudflare-ai-gateway", "gpt-5.1")!;

		await streamSimple(
			model,
			{
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			},
			{ headers: { Authorization: "Bearer upstream-token" } },
		).result();

		const clientOptions = mockState.lastClientOptions as { defaultHeaders?: Record<string, unknown> };
		expect(clientOptions.defaultHeaders?.Authorization).toBe("Bearer upstream-token");
		expect(clientOptions.defaultHeaders?.["cf-aig-authorization"]).toBe("Bearer cf-token");
	});

	it("sends session affinity headers for Workers AI through Cloudflare AI Gateway", async () => {
		vi.stubEnv("CLOUDFLARE_API_KEY", "cf-token");
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account-id");
		vi.stubEnv("CLOUDFLARE_GATEWAY_ID", "gateway-id");
		const workersModel = aiGatewayWorkersAiReasoningModel();

		await streamSimple(
			workersModel,
			{
				messages: [{ role: "user", content: "hi", timestamp: Date.now() }],
			},
			{ sessionId: "session-1" },
		).result();

		const clientOptions = mockState.lastClientOptions as { defaultHeaders?: Record<string, string> };
		expect(clientOptions.defaultHeaders?.session_id).toBe("session-1");
		expect(clientOptions.defaultHeaders?.["x-client-request-id"]).toBe("session-1");
		expect(clientOptions.defaultHeaders?.["x-session-affinity"]).toBe("session-1");
	});

	it("still emits tools: [] for Anthropic/LiteLLM proxy when conversation has tool history", async () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
		const model = { ...baseModel, api: "openai-completions" } as const;

		await streamSimple(
			model,
			{
				messages: [
					{ role: "user", content: "use the tool", timestamp: Date.now() },
					{
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "t1",
								name: "noop",
								arguments: {},
							},
						],
						stopReason: "toolUse",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						api: "openai-completions",
						provider: "openai",
						model: "gpt-4o-mini",
						timestamp: Date.now(),
					},
					{
						role: "toolResult",
						toolCallId: "t1",
						toolName: "noop",
						content: [{ type: "text", text: "done" }],
						isError: false,
						timestamp: Date.now(),
					},
				],
				tools: [],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { tools?: unknown[] };
		expect(Array.isArray(params.tools)).toBe(true);
		expect(params.tools).toEqual([]);
	});

	// Regression for code-yeongyu/oh-my-openagent#16137 (`/btw` after a tool-using
	// turn): a custom OpenAI-compatible endpoint that rejects an empty tools array
	// must not receive `tools: []` when the request has no tools.
	it("omits tools field for a custom OpenAI-compatible endpoint when conversation has tool history", async () => {
		const model = glmModel();

		await streamSimple(
			model,
			{
				systemPrompt: "You are helpful.",
				messages: toolHistoryMessages() as never,
				tools: [],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { tools?: unknown; messages?: Array<{ role?: string }> };
		expect("tools" in (params as object)).toBe(false);
		// The same endpoint also rejects the developer role; detection already
		// resolves it to `system` for this URL (open.bigmodel.cn is a Z.AI host).
		expect(params.messages?.[0]?.role).toBe("system");
	});

	// The keep-`[]` shape: an explicit opt-out still sends the empty array, so
	// Anthropic-via-proxy setups that require it keep working.
	it("still emits tools: [] when omitEmptyTools is explicitly false", async () => {
		const model = glmModel({ omitEmptyTools: false });

		await streamSimple(
			model,
			{
				messages: toolHistoryMessages() as never,
				tools: [],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { tools?: unknown[] };
		expect(Array.isArray(params.tools)).toBe(true);
		expect(params.tools).toEqual([]);
	});

	// The Anthropic-via-proxy shape: a Claude model routed through an
	// OpenAI-compatible proxy still gets `tools: []`, which the Anthropic side
	// requires when the history holds tool calls.
	it("still emits tools: [] for an Anthropic model through a proxy when conversation has tool history", async () => {
		const { compat: _compat, ...baseModel } = catalogModel("openrouter", "openai-completions");
		const model = {
			...baseModel,
			id: "anthropic/claude-sonnet-4-5",
			provider: "litellm",
			baseUrl: "https://proxy.example.com/v1",
			api: "openai-completions",
		} as unknown as Model<"openai-completions">;

		await streamSimple(
			model,
			{
				messages: toolHistoryMessages() as never,
				tools: [],
			},
			{ apiKey: "test" },
		).result();

		const params = mockState.lastParams as { tools?: unknown[] };
		expect(Array.isArray(params.tools)).toBe(true);
		expect(params.tools).toEqual([]);
	});

	it("resolves omitEmptyTools from URL detection", () => {
		expect(getOpenAICompletionsCompat(glmModel()).omitEmptyTools).toBe(true);
		const { compat: _compat, ...baseModel } = catalogModel("openrouter", "openai-completions");
		const openaiModel = {
			...baseModel,
			id: "gpt-4o-mini",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			api: "openai-completions",
		} as Model<"openai-completions">;
		expect(getOpenAICompletionsCompat(openaiModel).omitEmptyTools).toBe(false);
	});

	it("resolves omitEmptyTools from an explicit model compat override", () => {
		expect(getOpenAICompletionsCompat(glmModel({ omitEmptyTools: false })).omitEmptyTools).toBe(false);
		expect(getOpenAICompletionsCompat(glmModel({ omitEmptyTools: true })).omitEmptyTools).toBe(true);
	});
});
