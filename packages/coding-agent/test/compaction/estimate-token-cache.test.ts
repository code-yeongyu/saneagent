import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type ImageContent,
	type TextContent,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { markTransientMessage, serializeForEstimate } from "../../src/core/compaction/estimate-cache-key.ts";
import { estimateTokens } from "../../src/core/compaction/index.ts";
import { estimateTotalTokens } from "../../src/core/compaction/overflow-retry.ts";
import { ResidentStringStore } from "../../src/core/session-resident-store.ts";

function textMessage(text: string): AgentMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function prose(chars: number): string {
	return "lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(Math.ceil(chars / 57)).slice(0, chars);
}

function firstBlock(message: AgentMessage): { text: string } {
	if (message.role !== "user" || typeof message.content === "string") throw new Error("expected block content");
	const block = message.content[0];
	if (block?.type !== "text") throw new Error("expected a text block");
	return block;
}

function cjk(chars: number): string {
	return "\u6f22\u5b57".repeat(Math.ceil(chars / 2)).slice(0, chars);
}

function image(payloadChars: number): ImageContent {
	return { type: "image", mimeType: "image/png", data: "iVBORw0K".repeat(payloadChars / 8) };
}

function text(value: string): TextContent {
	return { type: "text", text: value };
}

function imageResult(content: (TextContent | ImageContent)[]): ToolResultMessage {
	return { role: "toolResult", toolCallId: "call-img", toolName: "eval", content, isError: false, timestamp: 1 };
}

type BlockContent = (TextContent | ImageContent)[];

/**
 * Every message role whose content can carry an image block (`messages.ts`, pi-ai `UserMessage`/`ToolResultMessage`),
 * with what one image adds to `estimateTokens`: a fixed 4,800 chars, except a configuration update, which counts 0.
 */
const imageBearingMessages: [string, number, (content: BlockContent) => AgentMessage][] = [
	["toolResult", 1200, imageResult],
	["user", 1200, (content) => ({ role: "user", content, timestamp: 1 })],
	["custom", 1200, (content) => ({ role: "custom", customType: "probe", content, display: true, timestamp: 1 })],
	["configurationUpdate", 0, (content) => ({ role: "configurationUpdate", content, effort: "high", timestamp: 1 })],
];

describe("per-message token estimate cache (senpi#2525)", () => {
	it("returns the same estimate for an unchanged message, and for a fresh equal copy", () => {
		const message = fauxAssistantMessage(
			[fauxToolCall("read", { path: "/src/a.ts", content: prose(400) }, { id: "call-1" })],
			{ stopReason: "toolUse" },
		);

		const first = estimateTokens(message);

		expect(estimateTokens(message)).toBe(first);
		expect(estimateTokens(structuredClone(message))).toBe(first);
		expect(estimateTotalTokens([message])).toBe(estimateTotalTokens([message]));
	});

	it("re-estimates when a block's text is swapped in place for a different length", () => {
		const message = textMessage(prose(4000));
		expect(estimateTokens(message)).toBe(1000);

		firstBlock(message).text = prose(1000);

		expect(estimateTokens(message)).toBe(250);
	});

	it("re-estimates a same-length swap whose first and last characters match (review M2)", () => {
		const plain = `a${"x ".repeat(511)}b`;
		const base64Run = `a${"QUJD".repeat(255)}ABb`;
		expect(base64Run.length).toBe(plain.length);
		const message = textMessage(plain);
		const plainEstimate = estimateTokens(message);

		firstBlock(message).text = base64Run;

		expect(estimateTokens(message)).toBe(estimateTokens(textMessage(base64Run)));
		expect(estimateTokens(message)).not.toBe(plainEstimate);
	});

	it("re-estimates when a numeric tool argument changes in place (review M2)", () => {
		const message = fauxAssistantMessage([fauxToolCall("read", { path: "/a", offset: 7 }, { id: "call-n" })], {
			stopReason: "toolUse",
		});
		estimateTokens(message);
		const call = message.content[0];
		if (call?.type !== "toolCall") throw new Error("expected a tool call");

		call.arguments = { ...call.arguments, offset: 7_000_000_000 };

		expect(estimateTokens(message)).toBe(estimateTokens(structuredClone(message)));
	});

	it("the wire estimate re-estimates after an in-place change (review M3)", () => {
		const message = textMessage(prose(4000));
		const before = estimateTotalTokens([message]);

		firstBlock(message).text = cjk(4000);

		expect(estimateTotalTokens([message])).toBe(estimateTotalTokens([textMessage(cjk(4000))]));
		expect(estimateTotalTokens([message])).toBeGreaterThan(before);
	});

	it("estimates correctly after tokenize and materialize swap strings in place", () => {
		const store = new ResidentStringStore();
		const message = textMessage(prose(40_000));
		const baseline = estimateTokens(message);
		expect(baseline).toBe(10_000);

		store.externalizeInPlace(message);
		const tokenized = estimateTokens(message);
		expect(tokenized).toBeLessThan(baseline);

		store.materializeInPlace(message);
		expect(estimateTokens(message)).toBe(baseline);
	});

	// senpi#8494: keying a screenshot must not serialize and hash its base64 on every estimate pass.
	it.each(imageBearingMessages)(
		"keys an image-bearing %s message without its image payload: the key input and both estimates ignore payload size",
		(_role, imageTokens, build) => {
			const small = build([text(cjk(400)), image(1024)]);
			const large = build([text(cjk(400)), image(3_000_000)]);
			// Without image blocks the message serializes exactly as before the fix: an oracle independent of it.
			const withoutImage = build([text(cjk(400))]);

			expect(serializeForEstimate(withoutImage)).toBe(JSON.stringify(withoutImage));
			expect(serializeForEstimate(large)).toBe(serializeForEstimate(small));
			expect(estimateTokens(large)).toBe(estimateTokens(withoutImage) + imageTokens);
			expect(estimateTotalTokens([large])).toBe(estimateTotalTokens([withoutImage]) + imageTokens);
		},
	);

	// senpi#8494: a message read back from a session file may hold a block that is not an object (here null);
	// it must key exactly as before, or the wire estimate loses its CJK correction.
	it("keys a replayed message holding a null content block exactly as JSON.stringify does", () => {
		const message: AgentMessage = JSON.parse(
			JSON.stringify({ role: "configurationUpdate", content: [null, text(cjk(2))], effort: "high", timestamp: 1 }),
		);

		expect(serializeForEstimate(message)).toBe(JSON.stringify(message));
		expect(estimateTotalTokens([message])).toBeGreaterThan(estimateTokens(message));
	});

	// senpi#8494: the payload-free key still carries every field the estimators read.
	it("re-estimates an image-bearing message whose text changes in place", () => {
		const block = text(prose(4000));
		const message = imageResult([block, image(4096)]);
		const before = estimateTokens(message);
		const beforeWire = estimateTotalTokens([message]);

		block.text = prose(1000);

		expect(estimateTokens(message)).toBe(before - 750);
		expect(estimateTotalTokens([message])).toBe(beforeWire - 750);
	});

	// senpi#8494: dropping the payload must not drop the block, which the estimate counts.
	it("re-estimates when an image block is added in place", () => {
		const message = imageResult([text(prose(400)), image(4096)]);
		const before = estimateTokens(message);
		const beforeWire = estimateTotalTokens([message]);

		message.content.push(image(4096));

		expect(estimateTokens(message)).toBe(before + 1200);
		expect(estimateTotalTokens([message])).toBe(beforeWire + 1200);
	});

	it("estimates a per-turn clone correctly, including after an in-place change (the uncached M1 path)", () => {
		const message = markTransientMessage(textMessage(prose(4000)));
		expect(estimateTokens(message)).toBe(1000);
		expect(estimateTotalTokens([message])).toBe(1000);

		firstBlock(message).text = prose(2000);

		expect(estimateTokens(message)).toBe(500);
		expect(estimateTotalTokens([message])).toBe(500);
	});
});
