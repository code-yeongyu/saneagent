import { gunzipSync } from "node:zlib";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stream as streamAnthropic, streamSimple as streamSimpleAnthropic } from "../src/api/anthropic-messages.ts";
import type { AnthropicOptions } from "../src/api/anthropic-messages.ts";
import type { Context, Model, SimpleStreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { catalogModel } from "./catalog-model.ts";

// Regression coverage for senpi#3280: automatically pick the 1h Anthropic prompt-cache TTL
// when cache retention is unconfigured and a turn can outlive the 5-minute default TTL.

const adaptiveModel = catalogModel(
	"anthropic",
	"anthropic-messages",
	(m) => m.reasoning && m.compat?.forceAdaptiveThinking === true,
	"first-party adaptive-thinking Anthropic model",
);

const budgetThinkingModel = catalogModel(
	"anthropic",
	"anthropic-messages",
	(m) => m.reasoning && m.thinkingLevelMap === undefined && m.compat?.forceAdaptiveThinking === undefined,
	"first-party budget-thinking Anthropic model",
);

type CacheControlBlock = { type: string; ttl?: string };

function sseResponse(): Response {
	const events = [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","usage":{"input_tokens":10,"output_tokens":0}}}\n',
		'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n',
		'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n',
		'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n',
		'event: message_stop\ndata: {"type":"message_stop"}\n',
	];
	return new Response(events.join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function decodeRequestBody(init?: RequestInit): Record<string, unknown> {
	const body = init?.body;
	if (typeof body === "string") {
		return JSON.parse(body) as Record<string, unknown>;
	}
	if (body instanceof Uint8Array) {
		const headers = new Headers(init?.headers);
		const bytes = headers.get("content-encoding") === "gzip" ? gunzipSync(body) : body;
		return JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>;
	}
	throw new Error("Expected serialized JSON request body");
}

function allCacheControls(params: Record<string, unknown>): CacheControlBlock[] {
	const controls: CacheControlBlock[] = [];
	if (Array.isArray(params.system)) {
		for (const block of params.system as Array<{ cache_control?: CacheControlBlock }>) {
			if (block.cache_control) controls.push(block.cache_control);
		}
	}
	if (Array.isArray(params.messages)) {
		for (const message of params.messages as Array<{ content?: unknown }>) {
			if (!Array.isArray(message.content)) continue;
			for (const block of message.content as Array<{ cache_control?: CacheControlBlock }>) {
				if (block.cache_control) controls.push(block.cache_control);
			}
		}
	}
	if (Array.isArray(params.tools)) {
		for (const tool of params.tools as Array<{ cache_control?: CacheControlBlock }>) {
			if (tool.cache_control) controls.push(tool.cache_control);
		}
	}
	return controls;
}

const context: Context = {
	systemPrompt: "You are concise.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
	tools: [{ name: "read", description: "Read a file", parameters: Type.Object({}) }],
};

async function captureDirectCacheControls(
	model: Model<"anthropic-messages">,
	options: Omit<AnthropicOptions, "apiKey" | "fetch"> = {},
): Promise<CacheControlBlock[]> {
	let payload: Record<string, unknown> | undefined;
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		payload = decodeRequestBody(init);
		return sseResponse();
	};
	await streamAnthropic(model, normalizeContext(context), {
		apiKey: ["sk-ant-api03", "test"].join("-"),
		fetch,
		...options,
	}).result();
	if (!payload) throw new Error("Expected request payload");
	return allCacheControls(payload);
}

async function captureSimpleCacheControls(
	model: Model<"anthropic-messages">,
	options: Omit<SimpleStreamOptions, "apiKey" | "fetch"> = {},
): Promise<CacheControlBlock[]> {
	let payload: Record<string, unknown> | undefined;
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		payload = decodeRequestBody(init);
		return sseResponse();
	};
	await streamSimpleAnthropic(model, normalizeContext(context), {
		apiKey: ["sk-ant-api03", "test"].join("-"),
		fetch,
		...options,
	}).result();
	if (!payload) throw new Error("Expected request payload");
	return allCacheControls(payload);
}

describe("automatic 1h Anthropic prompt-cache TTL for long turns (senpi#3280)", () => {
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

	it.each(["high", "xhigh", "max"] as const)(
		"selects 1h cache TTL for %s reasoning on first-party adaptive models",
		async (reasoning) => {
			const controls = await captureSimpleCacheControls(adaptiveModel, { reasoning });

			expect(controls.length).toBeGreaterThan(0);
			expect(controls.every((cc) => cc.type === "ephemeral" && cc.ttl === "1h")).toBe(true);
		},
	);

	it("selects 1h cache TTL for high thinking budgets on budget-thinking models", async () => {
		const simpleControls = await captureSimpleCacheControls(budgetThinkingModel, { reasoning: "high" });
		expect(simpleControls.length).toBeGreaterThan(0);
		expect(simpleControls.every((cc) => cc.type === "ephemeral" && cc.ttl === "1h")).toBe(true);

		const directControls = await captureDirectCacheControls(budgetThinkingModel, {
			thinkingEnabled: true,
			thinkingBudgetTokens: 16384,
		});
		expect(directControls.length).toBeGreaterThan(0);
		expect(directControls.every((cc) => cc.type === "ephemeral" && cc.ttl === "1h")).toBe(true);
	});

	it("selects 1h cache TTL when caller expects a long output (maxTokens >= 16384)", async () => {
		const directControls = await captureDirectCacheControls(adaptiveModel, { maxTokens: 16384 });
		expect(directControls.length).toBeGreaterThan(0);
		expect(directControls.every((cc) => cc.type === "ephemeral" && cc.ttl === "1h")).toBe(true);

		const simpleControls = await captureSimpleCacheControls(adaptiveModel, { maxTokens: 32768 });
		expect(simpleControls.length).toBeGreaterThan(0);
		expect(simpleControls.every((cc) => cc.type === "ephemeral" && cc.ttl === "1h")).toBe(true);
	});

	it("keeps the 5-minute default TTL for short turns across both stream and streamSimple", async () => {
		// Real catalog models carry maxTokens >= 32000; streamSimple's defaulted model ceiling must not look like an explicit long output.
		expect(adaptiveModel.maxTokens).toBeGreaterThanOrEqual(32000);

		for (const controls of [
			await captureDirectCacheControls(adaptiveModel),
			await captureDirectCacheControls(adaptiveModel, { maxTokens: 4096 }),
			await captureSimpleCacheControls(adaptiveModel),
			await captureSimpleCacheControls(adaptiveModel, { reasoning: "low" }),
			await captureSimpleCacheControls(adaptiveModel, { reasoning: "medium" }),
			await captureSimpleCacheControls(budgetThinkingModel, { reasoning: "low" }),
		]) {
			expect(controls.length).toBeGreaterThan(0);
			expect(controls.every((cc) => cc.type === "ephemeral" && cc.ttl === undefined)).toBe(true);
		}
	});

	it("lets explicit cacheRetention or PI_CACHE_RETENTION=short override the automatic 1h fallback", async () => {
		const callerOverride = await captureSimpleCacheControls(adaptiveModel, {
			reasoning: "max",
			cacheRetention: "short",
		});
		expect(callerOverride.every((cc) => cc.ttl === undefined)).toBe(true);

		const modelOverride = await captureSimpleCacheControls(
			{ ...adaptiveModel, cacheRetention: "short" },
			{ reasoning: "max" },
		);
		expect(modelOverride.every((cc) => cc.ttl === undefined)).toBe(true);

		const providerEnvOverride = await captureDirectCacheControls(adaptiveModel, {
			maxTokens: 32768,
			env: { PI_CACHE_RETENTION: "short" },
		});
		expect(providerEnvOverride.every((cc) => cc.ttl === undefined)).toBe(true);

		process.env.PI_CACHE_RETENTION = "short";
		const processEnvOverride = await captureSimpleCacheControls(adaptiveModel, { reasoning: "max" });
		expect(processEnvOverride.every((cc) => cc.ttl === undefined)).toBe(true);
	});

	it("never emits 1h TTL on non-first-party gateways that do not opt into long cache retention", async () => {
		const gatewayModel: Model<"anthropic-messages"> = {
			...adaptiveModel,
			baseUrl: "https://gateway.example.com/anthropic",
		};

		const controls = await captureSimpleCacheControls(gatewayModel, {
			reasoning: "max",
			maxTokens: 32768,
		});
		expect(controls.length).toBeGreaterThan(0);
		expect(controls.every((cc) => cc.type === "ephemeral" && cc.ttl === undefined)).toBe(true);
	});
});
