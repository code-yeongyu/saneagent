import { describe, expect, it } from "vitest";
import { clampThinkingLevelToModel } from "../../src/core/sdk.ts";
import {
	anthropicHighCeiling,
	anthropicXhighAndMax,
	anthropicAlwaysOnXhighAndMax,
	anthropicLegacyMax,
	openaiXhighCeiling,
	openaiAlwaysOnXhighCeiling,
} from "./thinking-level-fixtures.ts";

describe("clampThinkingLevelToModel", () => {
	it("clamps max to high on Anthropic models that do not expose xhigh/max", () => {
		expect(clampThinkingLevelToModel("max", anthropicHighCeiling())).toBe("high");
	});

	it("clamps xhigh to high on Anthropic models that do not expose xhigh/max", () => {
		expect(clampThinkingLevelToModel("xhigh", anthropicHighCeiling())).toBe("high");
	});

	it("preserves max on an Anthropic model with native max support", () => {
		expect(clampThinkingLevelToModel("max", anthropicXhighAndMax())).toBe("max");
	});

	it("preserves xhigh on an Anthropic model that exposes xhigh", () => {
		expect(clampThinkingLevelToModel("xhigh", anthropicXhighAndMax())).toBe("xhigh");
	});

	it("Given an always-on Anthropic reasoning model when max is selected then preserves max", () => {
		expect(clampThinkingLevelToModel("max", anthropicAlwaysOnXhighAndMax())).toBe("max");
	});

	it("Given an always-on Anthropic reasoning model when xhigh is selected then preserves xhigh", () => {
		expect(clampThinkingLevelToModel("xhigh", anthropicAlwaysOnXhighAndMax())).toBe("xhigh");
	});

	it("preserves max on an Anthropic model with the legacy max tier and no xhigh", () => {
		expect(clampThinkingLevelToModel("max", anthropicLegacyMax())).toBe("max");
	});

	it("downgrades max to xhigh on xhigh-only OpenAI models", () => {
		expect(clampThinkingLevelToModel("max", openaiXhighCeiling())).toBe("xhigh");
	});

	it("downgrades max to xhigh on an always-on xhigh-only OpenAI model", () => {
		expect(clampThinkingLevelToModel("max", openaiAlwaysOnXhighCeiling())).toBe("xhigh");
	});

	it("preserves xhigh on xhigh-only OpenAI models", () => {
		expect(clampThinkingLevelToModel("xhigh", openaiXhighCeiling())).toBe("xhigh");
	});

	it("forces off on non-reasoning models", () => {
		const nonReasoning = { ...anthropicHighCeiling(), reasoning: false };
		expect(clampThinkingLevelToModel("max", nonReasoning)).toBe("off");
	});

	it("forces off when model is undefined", () => {
		expect(clampThinkingLevelToModel("max", undefined)).toBe("off");
	});

	it("preserves lower levels unchanged on xhigh-capable models", () => {
		const model = anthropicXhighAndMax();
		expect(clampThinkingLevelToModel("medium", model)).toBe("medium");
		expect(clampThinkingLevelToModel("high", model)).toBe("high");
	});

	it("defaults undefined level to off", () => {
		expect(clampThinkingLevelToModel(undefined, anthropicXhighAndMax())).toBe("off");
	});
});
