import type { ContentBlockParam } from "@anthropic-ai/sdk/resources/messages.js";
import { describe, expect, it } from "vitest";
import { serializedPayloadBytes } from "../src/core/extensions/builtin/anthropic-subscription/prompt-directive-dedupe.ts";

const KOREAN = "토큰 와구먹는거 안고쳐진거같아여";
const EMOJI = "🔥🔥🔥";

function textBlocks(...texts: readonly string[]): ContentBlockParam[] {
	return texts.map((text) => ({ type: "text", text }) satisfies ContentBlockParam);
}

describe("serialized payload byte accounting", () => {
	// Bytes are pinned literals, not Buffer.byteLength, so the expectation is never computed by the code under test.
	it.each([
		["multibyte Korean text, not UTF-16 code units", KOREAN, 47],
		["surrogate-pair emoji", EMOJI, 12],
		["ASCII, where UTF-8 bytes and code units coincide", "plain ascii payload", 19],
	])("counts %s as UTF-8 bytes", (_label, text, bytes) => {
		expect(serializedPayloadBytes(textBlocks(text))).toBe(bytes);
	});

	it("sums every text block and ignores non-text blocks", () => {
		const blocks: ContentBlockParam[] = [
			...textBlocks(KOREAN, "ascii"),
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
		];

		expect(serializedPayloadBytes(blocks)).toBe(Buffer.byteLength(KOREAN, "utf8") + 5);
	});

	it("returns zero for an empty block list", () => {
		expect(serializedPayloadBytes([])).toBe(0);
	});
});
