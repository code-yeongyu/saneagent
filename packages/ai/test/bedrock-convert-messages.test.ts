import type { ConverseStreamCommandInput } from "@aws-sdk/client-bedrock-runtime";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	constructorCalls: [] as Array<Record<string, unknown>>,
	streamEvents: undefined as unknown[] | undefined,
}));

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}

	class BedrockRuntimeClient {
		constructor(config: Record<string, unknown>) {
			bedrockMock.constructorCalls.push(config);
		}

		send(): Promise<unknown> {
			if (bedrockMock.streamEvents) {
				const events = bedrockMock.streamEvents;
				return Promise.resolve({
					$metadata: { httpStatusCode: 200 },
					stream: (async function* () {
						yield* events;
					})(),
				});
			}
			return Promise.reject(new Error("mock send"));
		}
	}

	class ConverseStreamCommand {
		readonly input: unknown;

		constructor(input: unknown) {
			this.input = input;
		}
	}

	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: {
			END_TURN: "end_turn",
			STOP_SEQUENCE: "stop_sequence",
			MAX_TOKENS: "max_tokens",
			MODEL_CONTEXT_WINDOW_EXCEEDED: "model_context_window_exceeded",
			TOOL_USE: "tool_use",
		},
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { ONE_HOUR: "ONE_HOUR" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import type { Context, Message, Model, Tool } from "../src/types.ts";
import { resolveRootObjectSchema } from "../src/utils/tool-schema-compat.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const baseModel: Model<"bedrock-converse-stream"> = {
	id: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
	name: "Claude Sonnet 4.5 (US)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 64000,
	compat: { supportsStrictMode: true },
};

const novaModel: Model<"bedrock-converse-stream"> = {
	...baseModel,
	id: "amazon.nova-lite-v1:0",
	name: "Nova Lite",
	reasoning: false,
	compat: undefined,
};

async function capturePayload(context: Context, model = baseModel): Promise<unknown> {
	let capturedPayload: unknown;
	const s = streamBedrock(model, normalizeContext(context), {
		cacheRetention: "none",
		signal: AbortSignal.abort(),
		onPayload: (payload) => {
			capturedPayload = payload;
			return payload;
		},
	});
	for await (const event of s) {
		if (event.type === "error") break;
	}
	return capturedPayload;
}

describe("Bedrock constrained sampling", () => {
	it("gates native strict tool use by model capability", async () => {
		const context: Context = {
			messages: [{ role: "user", content: "Use the tool", timestamp: Date.now() }],
			tools: [
				{
					name: "lookup",
					description: "Look up a value",
					parameters: Type.Object({ value: Type.String() }),
					constrainedSampling: { type: "json_schema", strict: "require" },
				},
			],
		};
		const payload = await capturePayload(context);
		const toolConfig = (payload as { toolConfig: { tools: Array<{ toolSpec: { strict?: boolean } }> } }).toolConfig;
		expect(toolConfig.tools[0].toolSpec.strict).toBe(true);

		context.tools![0].constrainedSampling = { type: "json_schema", strict: "prefer" };
		const novaPayload = await capturePayload(context, novaModel);
		const novaToolConfig = (
			novaPayload as {
				toolConfig: { tools: Array<{ toolSpec: { strict?: boolean } }> };
			}
		).toolConfig;
		expect(novaToolConfig.tools[0].toolSpec.strict).toBeUndefined();
	});
});

describe("Bedrock tool arguments", () => {
	it("preserves empty property names in streamed tool arguments", async () => {
		bedrockMock.streamEvents = [
			{ messageStart: { role: "assistant" } },
			{
				contentBlockStart: {
					contentBlockIndex: 0,
					start: { toolUse: { toolUseId: "tool-1", name: "edit" } },
				},
			},
			{
				contentBlockDelta: {
					contentBlockIndex: 0,
					delta: {
						toolUse: {
							input: '{"path":"/workspace/foobar/file.js","edits":[{"oldText":"first","newText":"updated first"},{"oldText":"second","newText":"updated second","":""}]}',
						},
					},
				},
			},
			{ contentBlockStop: { contentBlockIndex: 0 } },
			{ messageStop: { stopReason: "tool_use" } },
		];

		try {
			const message = await streamBedrock(
				baseModel,
				normalizeContext({ messages: [{ role: "user", content: "Use the tool", timestamp: Date.now() }] }),
				{ cacheRetention: "none" },
			).result();

			expect(message.content[0]).toEqual({
				type: "toolCall",
				id: "tool-1",
				name: "edit",
				arguments: {
					path: "/workspace/foobar/file.js",
					edits: [
						{ oldText: "first", newText: "updated first" },
						{ oldText: "second", newText: "updated second", "": "" },
					],
				},
			});
		} finally {
			bedrockMock.streamEvents = undefined;
		}
	});
});

describe("bedrock convertMessages skips unknown content types", () => {
	it("skips unknown user content blocks instead of throwing", async () => {
		const messages: Message[] = [
			{
				role: "user",
				content: [
					{ type: "text", text: "hello" },
					{ type: "unknown", data: "foo" },
				] as any,
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toHaveLength(1);
		expect(p.messages[0].content[0]).toEqual({ text: "hello" });
	});

	it("skips unknown assistant content blocks instead of throwing", async () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{ type: "text", text: "hello" },
					{ type: "unknown", data: "foo" },
				] as any,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toHaveLength(1);
		expect(p.messages[0].content[0]).toEqual({ text: "hello" });
	});

	it("replaces user messages with only unknown content blocks with a placeholder", async () => {
		const messages: Message[] = [
			{
				role: "user",
				content: [{ type: "unknown", data: "foo" }] as any,
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "<empty>" }]);
	});

	it("replaces blank user string content with a placeholder", async () => {
		const payload = await capturePayload({
			messages: [{ role: "user", content: "   ", timestamp: Date.now() }],
		});
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "<empty>" }]);
	});

	it("filters blank user text blocks when other content remains", async () => {
		const payload = await capturePayload({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "" },
						{ type: "text", text: "hello" },
					],
					timestamp: Date.now(),
				},
			],
		});
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "hello" }]);
	});

	it("replaces user content emptied by surrogate sanitization with a placeholder", async () => {
		const payload = await capturePayload({
			messages: [{ role: "user", content: String.fromCharCode(0xd83d), timestamp: Date.now() }],
		});
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content).toEqual([{ text: "<empty>" }]);
	});

	it("skips assistant text blocks emptied by surrogate sanitization", async () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [{ type: "text", text: String.fromCharCode(0xd83d) }],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(0);
	});

	it("replaces blank tool result content with a placeholder", async () => {
		const messages: Message[] = [
			{
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "tool",
				content: [{ type: "text", text: "" }],
				isError: false,
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as {
			messages: Array<{ role: string; content: Array<{ toolResult: { content: unknown[] } }> }>;
		};
		expect(p.messages).toHaveLength(1);
		expect(p.messages[0].content[0].toolResult.content).toEqual([{ text: "<empty>" }]);
	});

	it("skips assistant messages with only unknown content blocks", async () => {
		const messages: Message[] = [
			{
				role: "assistant",
				content: [{ type: "unknown", data: "foo" }] as any,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		];
		const payload = await capturePayload({ messages });
		expect(payload).toBeDefined();
		const p = payload as { messages: Array<{ role: string; content: unknown[] }> };
		expect(p.messages).toHaveLength(0);
	});

	it("removes empty property names only from replayed Bedrock input", async () => {
		const toolArguments: { path: string; edits: Array<Record<string, string>> } = {
			path: "/workspace/foobar/file.js",
			edits: [
				{ oldText: "first", newText: "updated first" },
				{ oldText: "second", newText: "updated second", "": "" },
			],
		};
		const messages: Message[] = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "tool-1",
						name: "edit",
						arguments: toolArguments,
					},
				],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: baseModel.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "edit",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: Date.now(),
			},
			{ role: "user", content: "Continue", timestamp: Date.now() },
		];

		const payload = await capturePayload({ messages });
		const p = payload as {
			messages: Array<{ content: Array<{ toolUse?: { input: unknown } }> }>;
		};
		expect(p.messages[0].content[0].toolUse?.input).toEqual({
			path: "/workspace/foobar/file.js",
			edits: [
				{ oldText: "first", newText: "updated first" },
				{ oldText: "second", newText: "updated second" },
			],
		});
		expect(toolArguments.edits[1]).toEqual({ oldText: "second", newText: "updated second", "": "" });
	});
});

describe("Bedrock foreign tool call id normalization", () => {
	it("never collides when truncating long foreign tool call ids sharing a 64-char prefix", async () => {
		const sharedPrefix = `call_${"A".repeat(200)}`;
		const now = Date.now();
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const messages: Message[] = [
			{ role: "user", content: "run tools", timestamp: now - 3000 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: `${sharedPrefix}1111`, name: "bash", arguments: {} },
					{ type: "toolCall", id: `${sharedPrefix}2222`, name: "read", arguments: {} },
				],
				api: "openai-completions",
				provider: "moonshot",
				model: "kimi-k2-6",
				usage,
				stopReason: "toolUse",
				timestamp: now - 2000,
			},
			{
				role: "toolResult",
				toolCallId: `${sharedPrefix}1111`,
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: now - 1000,
			},
			{
				role: "toolResult",
				toolCallId: `${sharedPrefix}2222`,
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: now - 1000,
			},
		];

		const payload = await capturePayload({ messages });
		const p = payload as {
			messages: Array<{
				role: string;
				content: Array<{ toolUse?: { toolUseId?: string }; toolResult?: { toolUseId?: string } }>;
			}>;
		};
		const toolUseIds = p.messages
			.flatMap((message) => message.content)
			.map((block) => block.toolUse?.toolUseId)
			.filter((id): id is string => id !== undefined);
		const toolResultIds = p.messages
			.flatMap((message) => message.content)
			.map((block) => block.toolResult?.toolUseId)
			.filter((id): id is string => id !== undefined);

		expect(toolUseIds).toHaveLength(2);
		expect(new Set(toolUseIds).size).toBe(2);
		expect(new Set(toolResultIds)).toEqual(new Set(toolUseIds));
		for (const id of toolUseIds) {
			expect(id.length).toBeLessThanOrEqual(64);
			expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
		}
	});
});

async function captureToolSchema(parameters: Tool["parameters"], strict = false) {
	const original = structuredClone(parameters);
	const tool: Tool = { name: "fixture", description: "Fixture", parameters };
	if (strict) tool.constrainedSampling = { type: "json_schema", strict: "require" };
	const payload = (await capturePayload({
		messages: [{ role: "user", content: "test", timestamp: 0 }],
		tools: [tool],
	})) as ConverseStreamCommandInput;
	expect(parameters).toEqual(original);
	const spec = payload.toolConfig?.tools?.[0]?.toolSpec;
	if (!spec) throw new Error("No tool spec captured");
	return { schema: spec.inputSchema?.json as Record<string, unknown>, strict: spec.strict };
}

const schemaBranches = [
	{
		type: "object",
		properties: { count: { type: "integer", minimum: 1 }, left: { type: "string", description: "Left value" } },
		required: ["left"],
	},
	{
		type: "object",
		properties: { count: { type: "integer", maximum: 5 }, right: { type: "integer" } },
		required: ["right"],
	},
];

// #1947: the real request builder must emit object roots without dropping branch constraints.
it.each([
	["anyOf", ["common"], "anyOf"],
	["oneOf", ["common"], "anyOf"],
	["allOf", ["common", "left", "right"], "allOf"],
] as const)("normalizes Bedrock root %s", async (combiner, required, propertyCombiner) => {
	const parameters = {
		...(combiner === "allOf" ? { type: "object" } : {}),
		properties: { common: { type: "boolean" } },
		required: ["common"],
		[combiner]: schemaBranches,
	};
	if (combiner === "allOf") expect(resolveRootObjectSchema(parameters)).toEqual(parameters);
	const { schema } = await captureToolSchema(parameters);
	expect(schema.type).toBe("object");
	expect(schema).not.toHaveProperty(combiner);
	expect(schema.properties).toEqual({
		common: { type: "boolean" },
		left: schemaBranches[0].properties.left,
		right: schemaBranches[1].properties.right,
		count: { [propertyCombiner]: schemaBranches.map((branch) => branch.properties.count) },
	});
	expect(schema.required).toEqual(expect.arrayContaining([...required]));
	expect(schema.required).toHaveLength(required.length);
});

// Tool arguments are always a JSON object, so a root branch that cannot be one (nullable roots,
// boolean schemas, scalar types) never matches a call; dropping it lets the object branches merge.
it.each(["anyOf", "oneOf", "allOf"] as const)("drops non-object Bedrock root %s branches", async (combiner) => {
	const parameters = {
		[combiner]: [
			{ type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			{ type: "null" },
			true,
		],
	};
	const { schema } = await captureToolSchema(parameters);
	// A `true` branch accepts any object: in a union it leaves `path` optional (#7092); allOf still requires it.
	expect(schema).toEqual({
		type: "object",
		properties: { path: { type: "string" } },
		...(combiner === "allOf" ? { required: ["path"] } : { description: "REQUIRED for option 1: path." }),
	});
});

it.each([
	["an empty", []],
	["an all-scalar", [{ type: "string" }, { type: "null" }]],
])("removes %s Bedrock root union", async (_label, branches) => {
	const { schema } = await captureToolSchema({ properties: { path: { type: "string" } }, anyOf: branches });
	expect(schema).toEqual({ type: "object", properties: { path: { type: "string" } } });
});

it("adds Bedrock's missing root type without rewriting nested schemas", async () => {
	const parameters = { properties: { value: { anyOf: [{ type: "string" }, { type: "number" }] } } };
	expect((await captureToolSchema(parameters)).schema).toEqual({ type: "object", ...parameters });
});

it("normalizes the Bedrock root before required strict sampling", async () => {
	const { schema, strict } = await captureToolSchema({ anyOf: schemaBranches }, true);
	expect(strict).toBe(true);
	expect(schema.type).toBe("object");
	expect(schema).not.toHaveProperty("anyOf");
	expect(schema.required).toEqual(expect.arrayContaining(["count", "left", "right"]));
	expect(schema.additionalProperties).toBe(false);
});
