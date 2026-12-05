import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { normalizeContext, stream } from "../src/compat.ts";
import { getBuiltinModels } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";
import { catalogModel } from "./catalog-models.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

class PayloadCaptured extends Error {
	constructor() {
		super("payload captured");
		this.name = "PayloadCaptured";
	}
}

interface OpenAIResponsesCachePayload extends OpenAICompletionsCachePayload {
	prompt_cache_options?: { mode?: "explicit"; ttl?: "30m" };
}
function stopAfterPayload<TPayload>(capture: (payload: TPayload) => void): (payload: unknown) => never {
	return (payload: unknown): never => {
		capture(payload as TPayload);
		throw new PayloadCaptured();
	};
}

interface OpenAICompletionsCachePayload {
	prompt_cache_key?: string;
	prompt_cache_retention?: string;
}

interface AnthropicCachePayload {
	system?: Array<{ cache_control?: { type: string; ttl?: string } }>;
}

const isExplicitPromptCacheMode = (model: Model<"openai-responses">) =>
	model.compat?.supportsExplicitPromptCacheMode === true && model.compat.siwc !== true;

/** An OpenAI Responses model on the implicit prompt cache (`prompt_cache_retention`, no `prompt_cache_options`). */
const implicitCacheModel = () =>
	catalogModel(
		"openai",
		"openai-responses",
		(model) => !isExplicitPromptCacheMode(model) && model.compat?.supportsLongCacheRetention !== false,
		"implicit prompt cache mode with long retention",
	);

/** An OpenAI Responses model on the explicit prompt cache mode (`prompt_cache_options`). */
const explicitCacheModel = () =>
	catalogModel(
		"openai",
		"openai-responses",
		(model) => isExplicitPromptCacheMode(model) && model.compat?.supportsLongCacheRetention !== false,
		"explicit prompt cache mode with long retention",
	);

function builtinModelsOn<TApi extends Api>(provider: "openai" | "opencode" | "cerebras", api: TApi): Model<TApi>[] {
	return (getBuiltinModels(provider) as Model<Api>[]).filter((model): model is Model<TApi> => model.api === api);
}

const explicitCacheModels = builtinModelsOn("openai", "openai-responses").filter(isExplicitPromptCacheMode);
const opencodeShortCacheModels = builtinModelsOn("opencode", "openai-completions").filter(
	(model) => model.compat?.supportsLongCacheRetention === false,
);

describe("Cache Retention (PI_CACHE_RETENTION)", () => {
	const originalEnv = process.env.PI_CACHE_RETENTION;

	beforeEach(() => {
		delete process.env.PI_CACHE_RETENTION;
	});

	afterEach(() => {
		if (originalEnv !== undefined) {
			process.env.PI_CACHE_RETENTION = originalEnv;
		} else {
			delete process.env.PI_CACHE_RETENTION;
		}
	});

	const context = normalizeContext({
		systemPrompt: "You are a helpful assistant.",
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	});

	describe("Anthropic Provider", () => {
		it.skipIf(!process.env.ANTHROPIC_API_KEY)(
			"should use default 5m cache TTL when PI_CACHE_RETENTION is not set",
			async () => {
				const model = catalogModel("anthropic", "anthropic-messages");
				let capturedPayload: any = null;

				const s = stream(model, context, {
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				// Consume the stream to trigger the request
				for await (const _ of s) {
					// Just consume
				}

				expect(capturedPayload).not.toBeNull();
				expect(capturedPayload.system).toBeDefined();
				expect(capturedPayload.system[0].cache_control).toEqual({ type: "ephemeral" });
			},
		);

		it.skipIf(!process.env.ANTHROPIC_API_KEY)("should use 1h cache TTL when PI_CACHE_RETENTION=long", async () => {
			process.env.PI_CACHE_RETENTION = "long";
			const model = catalogModel("anthropic", "anthropic-messages");
			let capturedPayload: any = null;

			const s = stream(model, context, {
				onPayload: (payload) => {
					capturedPayload = payload;
				},
			});

			// Consume the stream to trigger the request
			for await (const _ of s) {
				// Just consume
			}

			expect(capturedPayload).not.toBeNull();
			// System prompt should have cache_control with ttl: "1h"
			expect(capturedPayload.system).toBeDefined();
			expect(capturedPayload.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		});

		it("defaults to 5m cache TTL on the canonical Anthropic API when cacheRetention is omitted", async () => {
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			let capturedPayload: AnthropicCachePayload | undefined;

			try {
				const s = streamAnthropic(baseModel, context, {
					apiKey: "fake-key",
					onPayload: stopAfterPayload<AnthropicCachePayload>((payload) => {
						capturedPayload = payload;
					}),
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch (error) {
				if (!(error instanceof PayloadCaptured)) throw error;
			}

			expect(capturedPayload).toBeDefined();
			expect(capturedPayload?.system?.[0]?.cache_control).toEqual({ type: "ephemeral" });
		});

		it("uses short cache retention when PI_CACHE_RETENTION explicitly opts out", async () => {
			process.env.PI_CACHE_RETENTION = "short";
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			let capturedPayload: AnthropicCachePayload | undefined;

			try {
				const s = streamAnthropic(baseModel, context, {
					apiKey: "fake-key",
					onPayload: stopAfterPayload<AnthropicCachePayload>((payload) => {
						capturedPayload = payload;
					}),
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch (error) {
				if (!(error instanceof PayloadCaptured)) throw error;
			}

			expect(capturedPayload).toBeDefined();
			expect(capturedPayload?.system?.[0]?.cache_control).toEqual({ type: "ephemeral" });
		});

		it("should omit ttl for non-api.anthropic.com baseUrl by default", async () => {
			process.env.PI_CACHE_RETENTION = "long";

			// Create a model with a different baseUrl (simulating a proxy)
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			const proxyModel = {
				...baseModel,
				baseUrl: "https://my-proxy.example.com/v1",
			};

			let capturedPayload: any = null;

			// We can't actually make the request (no proxy), but we can verify the payload
			// by using a mock or checking the logic directly
			// For this test, we'll import the helper directly

			// Since we can't easily test this without mocking, we'll skip the actual API call
			// and just verify the helper logic works correctly
			const { streamAnthropic } = await import("../src/providers/anthropic.ts");

			try {
				const s = streamAnthropic(proxyModel, context, {
					apiKey: "fake-key",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				// This will fail since we're using a fake key and fake proxy, but the payload should be captured
				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.system[0].cache_control).toEqual({ type: "ephemeral" });
		});

		it("should send the one-hour ttl for a proxy that opts into long cache retention", async () => {
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			const proxyModel = {
				...baseModel,
				baseUrl: "https://my-proxy.example.com/v1",
				compat: { supportsLongCacheRetention: true },
			};
			const capturedPayloads: AnthropicCachePayload[] = [];

			const { streamAnthropic } = await import("../src/providers/anthropic.ts");

			try {
				const s = streamAnthropic(proxyModel, context, {
					apiKey: "fake-key",
					cacheRetention: "long",
					onPayload: (payload) => {
						capturedPayloads.push(payload as AnthropicCachePayload);
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail: the proxy host does not exist.
			}

			const capturedPayload = capturedPayloads[0];
			expect(capturedPayload).toBeDefined();
			expect(capturedPayload?.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		});

		it("should omit ttl when supportsLongCacheRetention is false", async () => {
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			const proxyModel = {
				...baseModel,
				baseUrl: "https://my-proxy.example.com/v1",
				compat: { supportsLongCacheRetention: false },
			};
			let capturedPayload: any = null;

			const { streamAnthropic } = await import("../src/providers/anthropic.ts");

			try {
				const s = streamAnthropic(proxyModel, context, {
					apiKey: "fake-key",
					cacheRetention: "long",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.system[0].cache_control).toEqual({ type: "ephemeral" });
		});

		it("should omit cache_control when cacheRetention is none", async () => {
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			let capturedPayload: any = null;

			const { streamAnthropic } = await import("../src/providers/anthropic.ts");

			try {
				const s = streamAnthropic(baseModel, context, {
					apiKey: "fake-key",
					cacheRetention: "none",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.system[0].cache_control).toBeUndefined();
		});

		it("should add cache_control to string user messages", async () => {
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			let capturedPayload: any = null;

			const { streamAnthropic } = await import("../src/providers/anthropic.ts");

			try {
				const s = streamAnthropic(baseModel, context, {
					apiKey: "fake-key",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			const lastMessage = capturedPayload.messages[capturedPayload.messages.length - 1];
			expect(Array.isArray(lastMessage.content)).toBe(true);
			const lastBlock = lastMessage.content[lastMessage.content.length - 1];
			expect(lastBlock.cache_control).toEqual({ type: "ephemeral" });
		});

		it("should set 1h cache TTL when cacheRetention is long", async () => {
			const baseModel = catalogModel("anthropic", "anthropic-messages");
			let capturedPayload: any = null;

			const { streamAnthropic } = await import("../src/providers/anthropic.ts");

			try {
				const s = streamAnthropic(baseModel, context, {
					apiKey: "fake-key",
					cacheRetention: "long",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.system[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
		});

		it("uses model cacheRetention when request options omit cacheRetention", async () => {
			const model = {
				...catalogModel("anthropic", "anthropic-messages"),
				cacheRetention: "long",
			} satisfies Model<"anthropic-messages">;
			let capturedPayload: Record<string, unknown> | undefined;

			const s = streamAnthropic(model, context, {
				apiKey: "fake-key",
				onPayload: (payload) => {
					if (isRecord(payload)) {
						capturedPayload = payload;
					}
					return payload;
				},
			});

			for await (const event of s) {
				if (event.type === "error") break;
			}

			expect(capturedPayload).toMatchObject({
				system: [{ cache_control: { type: "ephemeral", ttl: "1h" } }],
			});
		});
	});

	describe("OpenAI Responses Provider", () => {
		it("lists explicit prompt cache mode models", () => {
			expect(explicitCacheModels.length).toBeGreaterThan(0);
		});

		it.each(explicitCacheModels)("does not enable cache warming from the documented TTL alone for $id", (model) => {
			expect(model.promptCache).toBeUndefined();
		});

		it.skipIf(!process.env.OPENAI_API_KEY)(
			"should not set prompt_cache_retention when PI_CACHE_RETENTION is not set",
			async () => {
				const model = implicitCacheModel();
				let capturedPayload: any = null;

				const s = stream(model, context, {
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				// Consume the stream to trigger the request
				for await (const _ of s) {
					// Just consume
				}

				expect(capturedPayload).not.toBeNull();
				expect(capturedPayload.prompt_cache_retention).toBeUndefined();
			},
		);

		it.skipIf(!process.env.OPENAI_API_KEY)(
			"should set prompt_cache_retention to 24h when PI_CACHE_RETENTION=long",
			async () => {
				process.env.PI_CACHE_RETENTION = "long";
				const model = implicitCacheModel();
				let capturedPayload: any = null;

				const s = stream(model, context, {
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				// Consume the stream to trigger the request
				for await (const _ of s) {
					// Just consume
				}

				expect(capturedPayload).not.toBeNull();
				expect(capturedPayload.prompt_cache_retention).toBe("24h");
			},
		);

		it("should set prompt_cache_retention for non-api.openai.com baseUrl by default", async () => {
			process.env.PI_CACHE_RETENTION = "long";

			// Create a model with a different baseUrl (simulating a proxy)
			const baseModel = implicitCacheModel();
			const proxyModel = {
				...baseModel,
				baseUrl: "https://my-proxy.example.com/v1",
			};

			let capturedPayload: any = null;

			const { streamOpenAIResponses } = await import("../src/providers/openai-responses.ts");

			try {
				const s = streamOpenAIResponses(proxyModel, context, {
					apiKey: "sk-fake-key",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				// This will fail since we're using a fake key and fake proxy, but the payload should be captured
				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.prompt_cache_retention).toBe("24h");
		});

		it("should omit prompt_cache_retention when supportsLongCacheRetention is false", async () => {
			const model = {
				...implicitCacheModel(),
				compat: { supportsLongCacheRetention: false },
			};
			let capturedPayload: any = null;

			const { streamOpenAIResponses } = await import("../src/providers/openai-responses.ts");

			try {
				const s = streamOpenAIResponses(model, context, {
					apiKey: "sk-fake-key",
					cacheRetention: "long",
					sessionId: "session-compat-false",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.prompt_cache_retention).toBeUndefined();
		});

		it("should omit prompt_cache_key and disable implicit writes when cacheRetention is none", async () => {
			const model = explicitCacheModel();
			let capturedPayload: OpenAIResponsesCachePayload | undefined;

			const { streamOpenAIResponses } = await import("../src/providers/openai-responses.ts");

			try {
				const s = streamOpenAIResponses(model, context, {
					apiKey: "sk-fake-key",
					cacheRetention: "none",
					sessionId: "session-1",
					onPayload: stopAfterPayload<OpenAIResponsesCachePayload>((payload) => {
						capturedPayload = payload;
					}),
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).toBeDefined();
			expect(capturedPayload?.prompt_cache_key).toBeUndefined();
			expect(capturedPayload?.prompt_cache_retention).toBeUndefined();
			expect(capturedPayload?.prompt_cache_options).toEqual({ mode: "explicit" });
		});

		it("should omit prompt_cache_options for models that reject it", async () => {
			const model = implicitCacheModel();
			let capturedPayload: OpenAIResponsesCachePayload | undefined;

			try {
				const s = streamOpenAIResponses(model, context, {
					apiKey: "sk-fake-key",
					cacheRetention: "none",
					sessionId: "session-1",
					onPayload: stopAfterPayload<OpenAIResponsesCachePayload>((payload) => {
						capturedPayload = payload;
					}),
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).toBeDefined();
			expect(capturedPayload?.prompt_cache_key).toBeUndefined();
			expect(capturedPayload?.prompt_cache_options).toBeUndefined();
		});

		it.each([
			["implicit prompt cache mode", implicitCacheModel, "24h", undefined],
			// senpi#6290: "long" buys the longest documented lifetime; "30m" is the default and bought nothing.
			["explicit prompt cache mode", explicitCacheModel, undefined, { ttl: "12h" }],
		] as const)(
			"should use the supported long cache field for %s",
			async (_mode, pickModel, retention, cacheOptions) => {
				const model = pickModel();
				let capturedPayload: OpenAIResponsesCachePayload | undefined;

				const { streamOpenAIResponses } = await import("../src/providers/openai-responses.ts");

				try {
					const s = streamOpenAIResponses(model, context, {
						apiKey: "fake-key",
						cacheRetention: "long",
						sessionId: "session-2",
						onPayload: stopAfterPayload<OpenAIResponsesCachePayload>((payload) => {
							capturedPayload = payload;
						}),
					});

					for await (const event of s) {
						if (event.type === "error") break;
					}
				} catch {
					// Expected to fail
				}

				expect(capturedPayload?.prompt_cache_key).toEqual(expect.stringMatching(/^.{1,64}$/));
				expect(capturedPayload?.prompt_cache_key).not.toBe("session-2");
				expect(capturedPayload?.prompt_cache_retention).toBe(retention);
				expect(capturedPayload?.prompt_cache_options).toEqual(cacheOptions);
			},
		);

		it("uses model cacheRetention when request options omit cacheRetention", async () => {
			const model = {
				...implicitCacheModel(),
				cacheRetention: "long",
			} satisfies Model<"openai-responses">;
			let capturedPayload: Record<string, unknown> | undefined;

			const s = streamOpenAIResponses(model, context, {
				apiKey: "fake-key",
				sessionId: "model-default-session",
				onPayload: (payload) => {
					if (isRecord(payload)) {
						capturedPayload = payload;
					}
					return payload;
				},
			});

			for await (const event of s) {
				if (event.type === "error") break;
			}

			expect(capturedPayload).toMatchObject({
				prompt_cache_key: expect.stringMatching(/^.{1,64}$/),
				prompt_cache_retention: "24h",
			});
		});
	});

	describe("OpenAI Completions Provider", () => {
		function createCompletionsModel(compat?: Model<"openai-completions">["compat"]): Model<"openai-completions"> {
			return {
				id: "test-model",
				name: "Test Model",
				api: "openai-completions",
				provider: "test-openai-completions",
				baseUrl: "https://my-proxy.example.com/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
				compat,
			};
		}

		it("should set prompt_cache_retention for non-api.openai.com baseUrl by default", async () => {
			let capturedPayload: any = null;
			const { streamOpenAICompletions } = await import("../src/providers/openai-completions.ts");

			try {
				const s = streamOpenAICompletions(createCompletionsModel(), context, {
					apiKey: "fake-key",
					cacheRetention: "long",
					sessionId: "session-completions",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.prompt_cache_key).toBe("session-completions");
			expect(capturedPayload.prompt_cache_retention).toBe("24h");
		});

		it("should omit prompt_cache_retention when supportsLongCacheRetention is false", async () => {
			let capturedPayload: any = null;
			const { streamOpenAICompletions } = await import("../src/providers/openai-completions.ts");

			try {
				const s = streamOpenAICompletions(createCompletionsModel({ supportsLongCacheRetention: false }), context, {
					apiKey: "fake-key",
					cacheRetention: "long",
					sessionId: "session-completions-false",
					onPayload: (payload) => {
						capturedPayload = payload;
					},
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).not.toBeNull();
			expect(capturedPayload.prompt_cache_key).toBeUndefined();
			expect(capturedPayload.prompt_cache_retention).toBeUndefined();
		});

		it("uses model cacheRetention when request options omit cacheRetention", async () => {
			let capturedPayload: Record<string, unknown> | undefined;
			const model = {
				...createCompletionsModel(),
				cacheRetention: "long",
			} satisfies Model<"openai-completions">;

			const s = streamOpenAICompletions(model, context, {
				apiKey: "fake-key",
				sessionId: "model-completions-session",
				onPayload: (payload) => {
					if (isRecord(payload)) {
						capturedPayload = payload;
					}
					return payload;
				},
			});

			for await (const event of s) {
				if (event.type === "error") break;
			}

			expect(capturedPayload).toMatchObject({
				prompt_cache_key: "model-completions-session",
				prompt_cache_retention: "24h",
			});
		});

		it("lists opencode completions models that opt out of long cache retention", () => {
			expect(opencodeShortCacheModels.length).toBeGreaterThan(0);
		});

		it.each(opencodeShortCacheModels)("should omit long cache retention for $provider/$id", async (model) => {
			let capturedPayload: OpenAICompletionsCachePayload | undefined;

			try {
				const s = streamOpenAICompletions(model, context, {
					apiKey: "fake-key",
					cacheRetention: "long",
					sessionId: "session-opencode-long-cache-unsupported",
					onPayload: stopAfterPayload<OpenAICompletionsCachePayload>((payload) => {
						capturedPayload = payload;
					}),
				});

				for await (const event of s) {
					if (event.type === "error") break;
				}
			} catch {
				// Expected to fail
			}

			expect(capturedPayload).toBeDefined();
			expect(capturedPayload?.prompt_cache_key).toBeUndefined();
			expect(capturedPayload?.prompt_cache_retention).toBeUndefined();
		});

		it.each(builtinModelsOn("cerebras", "openai-completions"))(
			"should omit strict field on tools for cerebras/$id",
			async (model) => {
				const contextWithTools = {
					messages: [
						{
							role: "system" as const,
							content: "test",
							toolsAdded: [
								{
									name: "t1",
									description: "strict tool",
									parameters: {
										type: "object" as const,
										properties: { x: { type: "string" } },
										required: ["x"],
									},
									constrainedSampling: { type: "json_schema" as const },
								},
								{
									name: "t2",
									description: "non-strict tool",
									parameters: {
										type: "object" as const,
										properties: { y: { type: "string" } },
										required: ["y"],
									},
								},
							],
							timestamp: 0,
						},
						{ role: "user" as const, content: "hello", timestamp: 1 },
					],
				};

				let capturedPayload: any;

				try {
					const s = streamOpenAICompletions(model, contextWithTools as any, {
						apiKey: "fake-key",
						sessionId: "test",
						onPayload: stopAfterPayload((payload: any) => {
							capturedPayload = payload;
						}),
					});

					for await (const event of s) {
						if (event.type === "error") break;
					}
				} catch {
					// Expected to fail
				}

				expect(model.compat?.supportsStrictMode).toBeUndefined();
				expect(capturedPayload).toBeDefined();
				const tools = capturedPayload?.tools as any[] | undefined;
				expect(tools).toBeDefined();
				for (const tool of tools!) {
					expect(tool.function).not.toHaveProperty("strict");
				}
			},
		);
	});
});
