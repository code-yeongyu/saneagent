/**
 * Test totalTokens field across all providers.
 *
 * totalTokens represents the total number of tokens processed by the LLM,
 * including input (with cache) and output (with thinking). This is the
 * base for calculating context size for the next request.
 *
 * - OpenAI Completions: Uses native total_tokens field
 * - OpenAI Responses: Uses native total_tokens field
 * - Google: Uses native totalTokenCount field
 * - Anthropic: Computed as input + output + cacheRead + cacheWrite
 * - Other OpenAI-compatible providers: Uses native total_tokens field
 */

import { describe, expect, it } from "vitest";
import { complete, getModel } from "../src/compat.ts";
import type { Api, Context, Model, StreamOptions, Usage } from "../src/types.ts";
import {
	BASETEN_LIVE_TEST_FLAG,
	getLiveEnvApiKey,
	OPENROUTER_LIVE_TEST_FLAG,
	QWEN_TOKEN_PLAN_LIVE_TEST_FLAG,
} from "./live-api-gates.ts";

type StreamOptionsWithExtras = StreamOptions & Record<string, unknown>;

import { hasAzureOpenAICredentials, resolveAzureDeploymentName } from "./azure-utils.ts";
import { hasBedrockCredentials } from "./bedrock-utils.ts";
import { hasCloudflareAiGatewayCredentials, hasCloudflareWorkersAICredentials, workersAiReasoningModel, aiGatewayWorkersAiReasoningModel } from "./cloudflare-utils.ts";
import { resolveApiKey } from "./oauth.ts";
import { catalogModel } from "./catalog-models.ts";

// Resolve OAuth tokens at module level (async, runs before tests)
const oauthTokens = await Promise.all([
	resolveApiKey("anthropic"),
	resolveApiKey("github-copilot"),
	resolveApiKey("chatgpt-subscription"),
]);
const [anthropicOAuthToken, githubCopilotToken, chatgptSubscriptionToken] = oauthTokens;
const openRouterApiKey = getLiveEnvApiKey("OPENROUTER_API_KEY", OPENROUTER_LIVE_TEST_FLAG);
const basetenApiKey = getLiveEnvApiKey("BASETEN_API_KEY", BASETEN_LIVE_TEST_FLAG);
const qwenTokenPlanApiKey = getLiveEnvApiKey("QWEN_TOKEN_PLAN_API_KEY", QWEN_TOKEN_PLAN_LIVE_TEST_FLAG);
const qwenTokenPlanCnApiKey = getLiveEnvApiKey("QWEN_TOKEN_PLAN_CN_API_KEY", QWEN_TOKEN_PLAN_LIVE_TEST_FLAG);

// Generate a long system prompt to trigger caching (>2k bytes for most providers)
const LONG_SYSTEM_PROMPT = `You are a helpful assistant. Be concise in your responses.

Here is some additional context that makes this system prompt long enough to trigger caching:

${Array(50)
	.fill(
		"Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris.",
	)
	.join("\n\n")}

Remember: Always be helpful and concise.`;

async function testTotalTokensWithCache<TApi extends Api>(
	llm: Model<TApi>,
	options: StreamOptionsWithExtras = {},
): Promise<{ first: Usage; second: Usage }> {
	// First request - no cache
	const context1: Context = {
		systemPrompt: LONG_SYSTEM_PROMPT,
		messages: [
			{
				role: "user",
				content: "What is 2 + 2? Reply with just the number.",
				timestamp: Date.now(),
			},
		],
	};

	const response1 = await complete(llm, context1, options);
	expect(response1.stopReason).toBe("stop");

	// Second request - should trigger cache read (same system prompt, add conversation)
	const context2: Context = {
		systemPrompt: LONG_SYSTEM_PROMPT,
		messages: [
			...context1.messages,
			response1, // Include previous assistant response
			{
				role: "user",
				content: "What is 3 + 3? Reply with just the number.",
				timestamp: Date.now(),
			},
		],
	};

	const response2 = await complete(llm, context2, options);
	expect(response2.stopReason).toBe("stop");

	return { first: response1.usage, second: response2.usage };
}

function logUsage(label: string, usage: Usage) {
	const computed = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	console.log(`  ${label}:`);
	console.log(
		`    input: ${usage.input}, output: ${usage.output}, cacheRead: ${usage.cacheRead}, cacheWrite: ${usage.cacheWrite}`,
	);
	console.log(`    totalTokens: ${usage.totalTokens}, computed: ${computed}`);
}

function assertTotalTokensEqualsComponents(usage: Usage) {
	const computed = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	expect(usage.totalTokens).toBe(computed);
}

describe("totalTokens field", () => {
	// =========================================================================
	// Anthropic
	// =========================================================================

	describe.skipIf(!process.env.ANTHROPIC_API_KEY)("Anthropic (API Key)", () => {
		it("anthropic-messages model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("anthropic", "anthropic-messages");

			console.log(`\nAnthropic / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.ANTHROPIC_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);

			// Anthropic should have cache activity
			const hasCache = second.cacheRead > 0 || second.cacheWrite > 0 || first.cacheWrite > 0;
			expect(hasCache).toBe(true);
		});
	});

	describe("Anthropic (OAuth)", () => {
		it.skipIf(!anthropicOAuthToken)(
			"Sonnet - should return totalTokens equal to sum of components",
			{ retry: 3, timeout: 60000 },
			async () => {
				const llm = catalogModel("anthropic", "anthropic-messages", (m) => m.id.includes("sonnet"), "a Sonnet");

				console.log(`\nAnthropic OAuth / ${llm.id}:`);
				const { first, second } = await testTotalTokensWithCache(llm, { apiKey: anthropicOAuthToken });

				logUsage("First request", first);
				logUsage("Second request", second);

				assertTotalTokensEqualsComponents(first);
				assertTotalTokensEqualsComponents(second);

				// Anthropic should have cache activity
				const hasCache = second.cacheRead > 0 || second.cacheWrite > 0 || first.cacheWrite > 0;
				expect(hasCache).toBe(true);
			},
		);
	});

	// =========================================================================
	// OpenAI
	// =========================================================================

	describe.skipIf(!process.env.OPENAI_API_KEY)("OpenAI Completions", () => {
		it("non-reasoning model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const { compat: _compat, ...baseModel } = catalogModel("openai", "openai-responses", (m) => !m.reasoning, "non-reasoning");
			void _compat;
			const llm: Model<"openai-completions"> = {
				...baseModel,
				api: "openai-completions",
			};

			console.log(`\nOpenAI Completions / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm);

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	describe.skipIf(!process.env.OPENAI_API_KEY)("OpenAI Responses", () => {
		it("non-reasoning model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("openai", "openai-responses", (m) => !m.reasoning, "non-reasoning");

			console.log(`\nOpenAI Responses / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm);

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	describe.skipIf(!hasAzureOpenAICredentials())("Azure OpenAI Responses", () => {
		it("non-reasoning model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("azure-openai-responses", "azure-openai-responses", (m) => !m.reasoning, "non-reasoning");
			const azureDeploymentName = resolveAzureDeploymentName(llm.id);
			const azureOptions = azureDeploymentName ? { azureDeploymentName } : {};

			console.log(`\nAzure OpenAI Responses / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, azureOptions);

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Google
	// =========================================================================

	describe.skipIf(!process.env.GEMINI_API_KEY)("Google", () => {
		it("Flash model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("google", "google-generative-ai", (m) => m.id.includes("flash"), "a Flash model");

			console.log(`\nGoogle / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm);

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// xAI
	// =========================================================================

	describe.skipIf(!process.env.XAI_API_KEY)("xAI", () => {
		it("openai-responses model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("xai", "openai-responses");

			console.log(`\nxAI / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.XAI_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Groq
	// =========================================================================

	describe.skipIf(!process.env.GROQ_API_KEY)("Groq", () => {
		it("gpt-oss model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("groq", "openai-completions", (m) => m.id.includes("gpt-oss"), "a gpt-oss model");

			console.log(`\nGroq / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.GROQ_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Cerebras
	// =========================================================================

	describe.skipIf(!process.env.CEREBRAS_API_KEY)("Cerebras", () => {
		it("gpt-oss model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("cerebras", "openai-completions", (m) => m.id.includes("gpt-oss"), "a gpt-oss model");

			console.log(`\nCerebras / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.CEREBRAS_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Cloudflare Workers AI
	// =========================================================================

	describe.skipIf(!hasCloudflareWorkersAICredentials())("Cloudflare Workers AI", () => {
		it("reasoning model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = workersAiReasoningModel();

			console.log(`\nCloudflare Workers AI / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.CLOUDFLARE_API_KEY,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Cloudflare AI Gateway
	// =========================================================================

	describe.skipIf(!hasCloudflareAiGatewayCredentials())("Cloudflare AI Gateway", () => {
		it("Workers AI reasoning model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = aiGatewayWorkersAiReasoningModel();

			console.log(`\nCloudflare AI Gateway / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.CLOUDFLARE_API_KEY,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Hugging Face
	// =========================================================================

	describe.skipIf(!process.env.HF_TOKEN)("Hugging Face", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", { retry: 3, timeout: 60000 }, async () => {
			const llm = catalogModel("huggingface", "openai-completions");

			console.log(`\nHugging Face / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.HF_TOKEN });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Together AI
	// =========================================================================

	describe.skipIf(!process.env.TOGETHER_API_KEY)("Together AI", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", { retry: 3, timeout: 60000 }, async () => {
			const llm = catalogModel("together", "openai-completions");

			console.log(`\nTogether AI / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.TOGETHER_API_KEY,
				reasoningEffort: "high",
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Baseten
	// =========================================================================

	describe.skipIf(!basetenApiKey)("Baseten", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", { retry: 3, timeout: 60000 }, async () => {
			const llm = catalogModel("baseten", "openai-completions");

			console.log(`\nBaseten / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: basetenApiKey,
				reasoningEffort: "high",
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// z.ai
	// =========================================================================

	describe.skipIf(!process.env.ZAI_API_KEY)("z.ai", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", { retry: 3, timeout: 60000 }, async () => {
			const llm = catalogModel("zai", "openai-completions");

			console.log(`\nz.ai / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.ZAI_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Mistral
	// =========================================================================

	describe.skipIf(!process.env.MISTRAL_API_KEY)("Mistral", () => {
		it("chat model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("mistral", "mistral-conversations");

			console.log(`\nMistral / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.MISTRAL_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// MiniMax
	// =========================================================================

	describe.skipIf(!process.env.MINIMAX_API_KEY)("MiniMax", () => {
		it("anthropic-messages model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("minimax", "anthropic-messages");

			console.log(`\nMiniMax / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.MINIMAX_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Xiaomi MiMo
	// =========================================================================

	describe.skipIf(!process.env.XIAOMI_API_KEY)("Xiaomi MiMo (API billing)", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("xiaomi", "openai-completions");

			console.log(`\nXiaomi MiMo / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.XIAOMI_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Xiaomi MiMo Token Plan CN
	// =========================================================================

	describe.skipIf(!process.env.XIAOMI_TOKEN_PLAN_CN_API_KEY)("Xiaomi MiMo Token Plan (CN)", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("xiaomi-token-plan-cn", "openai-completions");

			console.log(`\nXiaomi MiMo Token Plan CN / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.XIAOMI_TOKEN_PLAN_CN_API_KEY,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Xiaomi MiMo Token Plan AMS
	// =========================================================================

	describe.skipIf(!process.env.XIAOMI_TOKEN_PLAN_AMS_API_KEY)("Xiaomi MiMo Token Plan (AMS)", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("xiaomi-token-plan-ams", "openai-completions");

			console.log(`\nXiaomi MiMo Token Plan AMS / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.XIAOMI_TOKEN_PLAN_AMS_API_KEY,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Xiaomi MiMo Token Plan SGP
	// =========================================================================

	describe.skipIf(!process.env.XIAOMI_TOKEN_PLAN_SGP_API_KEY)("Xiaomi MiMo Token Plan (SGP)", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("xiaomi-token-plan-sgp", "openai-completions");

			console.log(`\nXiaomi MiMo Token Plan SGP / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.XIAOMI_TOKEN_PLAN_SGP_API_KEY,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Alibaba Token Plan
	// =========================================================================

	describe.skipIf(!process.env.ALIBABA_TOKEN_PLAN_API_KEY)("Alibaba Token Plan", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("alibaba-token-plan", "openai-completions");

			console.log(`\nAlibaba Token Plan / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.ALIBABA_TOKEN_PLAN_API_KEY,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Qwen Token Plan
	// =========================================================================

	describe.skipIf(!process.env.OPENGATEWAY_API_KEY)("OpenGateway", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("opengateway", "openai-completions");

			console.log(`\nOpenGateway / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: process.env.OPENGATEWAY_API_KEY,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
		});
	});

	describe.skipIf(!qwenTokenPlanApiKey)("Qwen Token Plan", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("qwen-token-plan", "openai-completions");

			console.log(`\nQwen Token Plan / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: qwenTokenPlanApiKey,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Qwen Token Plan Individual
	// =========================================================================

	describe.skipIf(!qwenTokenPlanApiKey)("Qwen Token Plan Individual", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("qwen-token-plan-individual", "openai-completions");

			console.log(`\nQwen Token Plan Individual / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: qwenTokenPlanApiKey,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Qwen Token Plan CN
	// =========================================================================

	describe.skipIf(!qwenTokenPlanCnApiKey)("Qwen Token Plan (CN)", () => {
		it("openai-completions model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("qwen-token-plan-cn", "openai-completions");

			console.log(`\nQwen Token Plan CN / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, {
				apiKey: qwenTokenPlanCnApiKey,
			});

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Kimi For Coding
	// =========================================================================

	describe.skipIf(!process.env.KIMI_API_KEY)("Kimi For Coding", () => {
		it("kimi-for-coding - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = getModel("kimi-coding", "kimi-for-coding");

			console.log(`\nKimi For Coding / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.KIMI_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// Vercel AI Gateway
	// =========================================================================

	describe.skipIf(!process.env.AI_GATEWAY_API_KEY)("Vercel AI Gateway", () => {
		it("Gemini model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("vercel-ai-gateway", "anthropic-messages", (m) => m.id.startsWith("google/gemini-"), "a Gemini model");

			console.log(`\nVercel AI Gateway / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: process.env.AI_GATEWAY_API_KEY });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// OpenRouter - Multiple backend providers
	// =========================================================================

	describe.skipIf(!openRouterApiKey)("OpenRouter", () => {
		it("Claude Sonnet - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("openrouter", "anthropic-messages", (m) => m.id.startsWith("anthropic/claude-sonnet"), "a Claude Sonnet");

			console.log(`\nOpenRouter / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: openRouterApiKey });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});

		it("DeepSeek model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("openrouter", "openai-completions", (m) => m.id.startsWith("deepseek/"), "a DeepSeek model");

			console.log(`\nOpenRouter / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: openRouterApiKey });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});

		it("Mistral model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("openrouter", "openai-completions", (m) => m.id.startsWith("mistralai/"), "a Mistral model");

			console.log(`\nOpenRouter / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: openRouterApiKey });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});

		it("Gemini model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("openrouter", "openai-completions", (m) => m.id.startsWith("google/gemini-"), "a Gemini model");

			console.log(`\nOpenRouter / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: openRouterApiKey });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});

		it("DeepSeek model - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("openrouter", "openai-completions", (m) => m.id.startsWith("deepseek/"), "a DeepSeek model");

			console.log(`\nOpenRouter / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm, { apiKey: openRouterApiKey });

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// GitHub Copilot (OAuth)
	// =========================================================================

	describe("GitHub Copilot (OAuth)", () => {
		it.skipIf(!githubCopilotToken)(
			"Claude Haiku - should return totalTokens equal to sum of components",
			{ retry: 3, timeout: 60000 },
			async () => {
				const llm = catalogModel("github-copilot", "anthropic-messages", (m) => m.id.includes("haiku"), "a Claude Haiku");

				console.log(`\nGitHub Copilot / ${llm.id}:`);
				const { first, second } = await testTotalTokensWithCache(llm, { apiKey: githubCopilotToken });

				logUsage("First request", first);
				logUsage("Second request", second);

				assertTotalTokensEqualsComponents(first);
				assertTotalTokensEqualsComponents(second);
			},
		);

		it.skipIf(!githubCopilotToken)(
			"Claude Sonnet - should return totalTokens equal to sum of components",
			{ retry: 3, timeout: 60000 },
			async () => {
				const llm = catalogModel("github-copilot", "anthropic-messages", (m) => m.id.includes("sonnet"), "a Claude Sonnet");

				console.log(`\nGitHub Copilot / ${llm.id}:`);
				const { first, second } = await testTotalTokensWithCache(llm, { apiKey: githubCopilotToken });

				logUsage("First request", first);
				logUsage("Second request", second);

				assertTotalTokensEqualsComponents(first);
				assertTotalTokensEqualsComponents(second);
			},
		);
	});

	// =========================================================================
	// =========================================================================

	// =========================================================================
	// =========================================================================

	describe.skipIf(!hasBedrockCredentials())("Amazon Bedrock", () => {
		it("global Claude Sonnet - should return totalTokens equal to sum of components", {
			retry: 3,
			timeout: 60000,
		}, async () => {
			const llm = catalogModel("amazon-bedrock", "bedrock-converse-stream", (m) => m.id.startsWith("global.anthropic.claude-sonnet"), "a global Claude Sonnet");

			console.log(`\nAmazon Bedrock / ${llm.id}:`);
			const { first, second } = await testTotalTokensWithCache(llm);

			logUsage("First request", first);
			logUsage("Second request", second);

			assertTotalTokensEqualsComponents(first);
			assertTotalTokensEqualsComponents(second);
		});
	});

	// =========================================================================
	// OpenAI Codex (OAuth)
	// =========================================================================

	describe("OpenAI Codex (OAuth)", () => {
		it.skipIf(!chatgptSubscriptionToken)(
			"openai-codex-responses model - should return totalTokens equal to sum of components",
			{ retry: 3, timeout: 60000 },
			async () => {
				const llm = catalogModel("chatgpt-subscription", "openai-codex-responses");

				console.log(`\nOpenAI Codex / ${llm.id}:`);
				const { first, second } = await testTotalTokensWithCache(llm, { apiKey: chatgptSubscriptionToken });

				logUsage("First request", first);
				logUsage("Second request", second);

				assertTotalTokensEqualsComponents(first);
				assertTotalTokensEqualsComponents(second);
			},
		);
	});
});
