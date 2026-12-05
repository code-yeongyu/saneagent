import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { buildAnthropicWarmPromptCacheParams, stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Context, Model, ToolResultMessage } from "../src/types.ts";

import { normalizeContext } from "../src/utils/transcript.ts";
import { catalogModel } from "./catalog-models.ts";

const FIRST_TOOL_USE_ID = "toolu_first";
const SECOND_TOOL_USE_ID = "toolu_second";
const THIRD_TOOL_USE_ID = "toolu_third";

function toolResultMessage(toolCallId: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text: `${toolCallId} result` }],
		isError: false,
		timestamp: 1,
	};
}

function markedToolResultIds(params: ReturnType<typeof buildAnthropicWarmPromptCacheParams>): string[] {
	const markedIds: string[] = [];
	for (const message of params.messages) {
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type === "tool_result" && block.cache_control !== undefined) {
				markedIds.push(block.tool_use_id);
			}
		}
	}
	return markedIds;
}

function cacheBreakpointCount(params: ReturnType<typeof buildAnthropicWarmPromptCacheParams>): number {
	return JSON.stringify(params).match(/"cache_control"/g)?.length ?? 0;
}

interface CacheMarkerSnapshot {
	readonly toolResultIds: readonly string[];
	readonly breakpointCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function cacheMarkerSnapshot(payload: unknown): CacheMarkerSnapshot {
	const toolResultIds: string[] = [];
	const messages = isRecord(payload) && Array.isArray(payload.messages) ? payload.messages : [];
	for (const message of messages) {
		if (!isRecord(message) || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (
				isRecord(block) &&
				block.type === "tool_result" &&
				"cache_control" in block &&
				typeof block.tool_use_id === "string"
			) {
				toolResultIds.push(block.tool_use_id);
			}
		}
	}
	return {
		toolResultIds,
		breakpointCount: (JSON.stringify(payload) ?? "").match(/"cache_control"/g)?.length ?? 0,
	};
}

function sseResponse(): Response {
	const events = [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","usage":{"input_tokens":1,"output_tokens":0}}}\n',
		'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n',
		'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n',
		'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n',
		'event: message_stop\ndata: {"type":"message_stop"}\n',
	];
	return new Response(events.join("\n"), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function captureCacheMarkers(
	model: Model<"anthropic-messages">,
	context: Context,
	cacheRetention?: "none",
): Promise<CacheMarkerSnapshot> {
	let payload: unknown;
	const fetch: typeof globalThis.fetch = async (_input, init) => {
		payload = JSON.parse(String(init?.body));
		return sseResponse();
	};
	const response = streamAnthropic(model, normalizeContext(context), {
		apiKey: ["sk-ant-api03", "test"].join("-"),
		fetch,
		...(cacheRetention ? { cacheRetention } : {}),
	});
	await response.result();
	if (payload === undefined) throw new Error("Expected the request payload");
	return cacheMarkerSnapshot(payload);
}

function toolLoopContexts(systemPrompt?: string): readonly [Context, Context, Context] {
	const firstToolLoop: Context = {
		...(systemPrompt ? { systemPrompt } : {}),
		messages: [
			{ role: "user", content: "Inspect the repository", timestamp: 1 },
			fauxAssistantMessage(fauxToolCall("read", {}, { id: FIRST_TOOL_USE_ID }), { stopReason: "toolUse" }),
			toolResultMessage(FIRST_TOOL_USE_ID),
		],
		tools: [{ name: "read", description: "Read a file", parameters: Type.Object({}) }],
	};
	const secondToolLoop: Context = {
		...firstToolLoop,
		messages: [
			...firstToolLoop.messages,
			fauxAssistantMessage(fauxToolCall("read", {}, { id: SECOND_TOOL_USE_ID }), { stopReason: "toolUse" }),
			toolResultMessage(SECOND_TOOL_USE_ID),
		],
	};
	const thirdToolLoop: Context = {
		...secondToolLoop,
		messages: [
			...secondToolLoop.messages,
			fauxAssistantMessage(fauxToolCall("read", {}, { id: THIRD_TOOL_USE_ID }), { stopReason: "toolUse" }),
			toolResultMessage(THIRD_TOOL_USE_ID),
		],
	};
	return [firstToolLoop, secondToolLoop, thirdToolLoop];
}

describe("Anthropic cache checkpoints", () => {
	it("retains the preceding tool-result checkpoint while marking a new tool-result tail", () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const firstToolLoop: Context = {
			systemPrompt: "You are concise.",
			messages: [
				{ role: "user", content: "Inspect the repository", timestamp: 1 },
				fauxAssistantMessage(fauxToolCall("read", {}, { id: FIRST_TOOL_USE_ID }), { stopReason: "toolUse" }),
				toolResultMessage(FIRST_TOOL_USE_ID),
			],
			tools: [{ name: "read", description: "Read a file", parameters: Type.Object({}) }],
		};
		const secondToolLoop: Context = {
			...firstToolLoop,
			messages: [
				...firstToolLoop.messages,
				fauxAssistantMessage(fauxToolCall("read", {}, { id: SECOND_TOOL_USE_ID }), { stopReason: "toolUse" }),
				toolResultMessage(SECOND_TOOL_USE_ID),
			],
		};
		const thirdToolLoop: Context = {
			...secondToolLoop,
			messages: [
				...secondToolLoop.messages,
				fauxAssistantMessage(fauxToolCall("read", {}, { id: THIRD_TOOL_USE_ID }), { stopReason: "toolUse" }),
				toolResultMessage(THIRD_TOOL_USE_ID),
			],
		};

		expect(markedToolResultIds(buildAnthropicWarmPromptCacheParams(model, firstToolLoop))).toEqual([
			FIRST_TOOL_USE_ID,
		]);
		expect(markedToolResultIds(buildAnthropicWarmPromptCacheParams(model, secondToolLoop))).toEqual([
			FIRST_TOOL_USE_ID,
			SECOND_TOOL_USE_ID,
		]);
		expect(markedToolResultIds(buildAnthropicWarmPromptCacheParams(model, thirdToolLoop))).toEqual([
			SECOND_TOOL_USE_ID,
			THIRD_TOOL_USE_ID,
		]);
		expect(cacheBreakpointCount(buildAnthropicWarmPromptCacheParams(model, thirdToolLoop))).toBe(4);
	});

	it("retains two rolling checkpoints on the wire when a context system prompt holds the system checkpoint", async () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const [firstToolLoop, secondToolLoop, thirdToolLoop] = toolLoopContexts("Keep the response concise.");

		expect((await captureCacheMarkers(model, firstToolLoop)).toolResultIds).toEqual([FIRST_TOOL_USE_ID]);
		expect((await captureCacheMarkers(model, secondToolLoop)).toolResultIds).toEqual([
			FIRST_TOOL_USE_ID,
			SECOND_TOOL_USE_ID,
		]);
		const thirdSnapshot = await captureCacheMarkers(model, thirdToolLoop);
		expect(thirdSnapshot.toolResultIds).toEqual([SECOND_TOOL_USE_ID, THIRD_TOOL_USE_ID]);
		expect(thirdSnapshot.breakpointCount).toBe(4);
	});

	it("marks only the tail when there is no preceding tool-result checkpoint", async () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const [firstToolLoop] = toolLoopContexts();

		expect((await captureCacheMarkers(model, firstToolLoop)).toolResultIds).toEqual([FIRST_TOOL_USE_ID]);
	});

	it("omits every cache marker when cache retention is none", async () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const [, , thirdToolLoop] = toolLoopContexts("Keep the response concise.");

		expect((await captureCacheMarkers(model, thirdToolLoop, "none")).breakpointCount).toBe(0);
	});

	it("does not mark an unpaired tool result", async () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const [firstToolLoop] = toolLoopContexts();
		const unpairedResultContext: Context = {
			...firstToolLoop,
			messages: [...firstToolLoop.messages, toolResultMessage("toolu_unpaired")],
		};

		expect((await captureCacheMarkers(model, unpairedResultContext)).toolResultIds).toEqual([]);
	});

	it("does not add a rolling checkpoint to an ordinary multi-turn history", () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const params = buildAnthropicWarmPromptCacheParams(model, {
			messages: [
				{ role: "user", content: "first", timestamp: 1 },
				fauxAssistantMessage([{ type: "text", text: "answer" }], { stopReason: "stop" }),
				{ role: "user", content: "second", timestamp: 2 },
			],
		});

		expect(cacheBreakpointCount(params)).toBe(1);
	});

	it("preserves standalone string user content when cache retention is none", () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const params = buildAnthropicWarmPromptCacheParams(
			model,
			{ messages: [{ role: "user", content: "standalone", timestamp: 1 }] },
			{ cacheRetention: "none" },
		);

		expect(params.messages).toEqual([{ role: "user", content: "standalone" }]);
	});

	it("handles empty history without creating checkpoints", () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		expect(cacheBreakpointCount(buildAnthropicWarmPromptCacheParams(model, { messages: [] }))).toBe(0);
	});

	it("does not create rolling checkpoints across a long non-tool history", () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const messages = Array.from({ length: 13 }, (_, index) =>
			index % 2 === 0
				? { role: "user" as const, content: `user ${index}`, timestamp: index }
				: fauxAssistantMessage([{ type: "text", text: `assistant ${index}` }], { stopReason: "stop" }),
		);

		expect(cacheBreakpointCount(buildAnthropicWarmPromptCacheParams(model, { messages }))).toBe(1);
	});

	it("retains checkpoints across the compaction boundary before the latest tool loop", () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const params = buildAnthropicWarmPromptCacheParams(model, {
			messages: [
				{ role: "user", content: "compacted summary", timestamp: 1 },
				fauxAssistantMessage(fauxToolCall("read", {}, { id: FIRST_TOOL_USE_ID }), { stopReason: "toolUse" }),
				toolResultMessage(FIRST_TOOL_USE_ID),
			],
		});

		expect(markedToolResultIds(params)).toEqual([FIRST_TOOL_USE_ID]);
		expect(cacheBreakpointCount(params)).toBe(2);
	});

	it("retains checkpoints after coalescing an interrupted tool turn with user text", () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const params = buildAnthropicWarmPromptCacheParams(model, {
			messages: [
				{ role: "user", content: "first", timestamp: 1 },
				fauxAssistantMessage(fauxToolCall("read", {}, { id: FIRST_TOOL_USE_ID }), { stopReason: "toolUse" }),
				toolResultMessage(FIRST_TOOL_USE_ID),
				{ role: "user", content: "continue", timestamp: 2 },
			],
		});
		const messages = params.messages;

		expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(messages[2].content).toEqual([
			{ type: "tool_result", tool_use_id: FIRST_TOOL_USE_ID, content: "toolu_first result", is_error: false },
			{ type: "text", text: "continue", cache_control: { type: "ephemeral" } },
		]);
		expect(cacheBreakpointCount(params)).toBeLessThanOrEqual(4);
		expect(cacheBreakpointCount(params)).toBe(2);
	});

	describe("stable-prefix checkpoints from context reduction (senpi#3242)", () => {
		const ids = ["toolu_a", "toolu_b", "toolu_c", "toolu_d"];
		function loop(marked: readonly string[], systemPrompt?: string): Context {
			return {
				...(systemPrompt === undefined ? {} : { systemPrompt }),
				messages: [
					{ role: "user", content: "Inspect the repository", timestamp: 1 },
					...ids.flatMap((id) => [
						{
							...fauxAssistantMessage(fauxToolCall("read", {}, { id }), { stopReason: "toolUse" }),
							...(marked.includes(id) ? { promptCacheBreakpoint: true as const } : {}),
						},
						toolResultMessage(id),
					]),
				],
				tools: [{ name: "read", description: "Read a file", parameters: Type.Object({}) }],
			};
		}
		function markedToolUseIds(params: ReturnType<typeof buildAnthropicWarmPromptCacheParams>): string[] {
			return params.messages.flatMap((message) =>
				Array.isArray(message.content)
					? message.content.flatMap((block) =>
							block.type === "tool_use" && block.cache_control !== undefined ? [block.id] : [],
						)
					: [],
			);
		}
		const toolsMarked = (params: ReturnType<typeof buildAnthropicWarmPromptCacheParams>) =>
			JSON.stringify(params.tools ?? []).includes("cache_control");

		it("marks the stable prefix and gives it the preceding tool-loop checkpoint's slot", () => {
			const model = catalogModel("anthropic", "anthropic-messages");
			const params = buildAnthropicWarmPromptCacheParams(model, loop(["toolu_b"], "You are concise."));

			expect(markedToolUseIds(params)).toEqual(["toolu_b"]);
			expect(markedToolResultIds(params)).toEqual(["toolu_d"]);
			expect(toolsMarked(params)).toBe(true);
			expect(cacheBreakpointCount(params)).toBe(4);
		});

		it("keeps both boundaries of a frontier step when the system holds a checkpoint, freeing the tools slot", () => {
			const model = catalogModel("anthropic", "anthropic-messages");
			const params = buildAnthropicWarmPromptCacheParams(model, loop(["toolu_a", "toolu_c"], "You are concise."));

			expect(markedToolUseIds(params)).toEqual(["toolu_a", "toolu_c"]);
			expect(markedToolResultIds(params)).toEqual(["toolu_d"]);
			expect(toolsMarked(params)).toBe(false);
			expect(cacheBreakpointCount(params)).toBe(4);
		});

		it("keeps only the older boundary when nothing in the system prompt can cover the tools", () => {
			const model = catalogModel("anthropic", "anthropic-messages");
			const params = buildAnthropicWarmPromptCacheParams(model, loop(["toolu_a", "toolu_c"]));

			expect(markedToolUseIds(params)).toEqual(["toolu_a"]);
			expect(toolsMarked(params)).toBe(true);
			expect(cacheBreakpointCount(params)).toBeLessThanOrEqual(4);
		});
	});
});
