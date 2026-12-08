import { describe, expect, it } from "vitest";
import { clampThinkingLevelToModel } from "../../src/core/sdk.ts";
import { anthropicHighCeiling, anthropicLegacyMax, openaiXhighCeiling } from "./thinking-level-fixtures.ts";

const THINKING_LEVELS_WITH_XHIGH = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const THINKING_LEVELS_WITH_MAX = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;

type ThinkingLevel = (typeof THINKING_LEVELS_WITH_MAX)[number];

function clampWithAvailableLevels(level: ThinkingLevel, availableLevels: readonly ThinkingLevel[]): ThinkingLevel {
	const ordered = THINKING_LEVELS_WITH_MAX;
	const available = new Set<ThinkingLevel>(availableLevels);
	const requestedIndex = ordered.indexOf(level);
	if (requestedIndex === -1) {
		return availableLevels[0] ?? "off";
	}
	for (let i = requestedIndex; i >= 0; i--) {
		const candidate = ordered[i];
		if (available.has(candidate)) return candidate;
	}
	for (let i = requestedIndex + 1; i < ordered.length; i++) {
		const candidate = ordered[i];
		if (available.has(candidate)) return candidate;
	}
	return availableLevels[0] ?? "off";
}

describe("AgentSession _clampThinkingLevel contract on model switch", () => {
	it("max downgrades to xhigh when new model exposes xhigh but not max", () => {
		expect(clampWithAvailableLevels("max", THINKING_LEVELS_WITH_XHIGH)).toBe("xhigh");
	});

	it("max downgrades to high when new model has only basic thinking", () => {
		expect(clampWithAvailableLevels("max", THINKING_LEVELS)).toBe("high");
	});

	it("xhigh downgrades to high when new model has only basic thinking", () => {
		expect(clampWithAvailableLevels("xhigh", THINKING_LEVELS)).toBe("high");
	});

	it("max stays max when new model supports native max", () => {
		expect(clampWithAvailableLevels("max", THINKING_LEVELS_WITH_MAX)).toBe("max");
	});

	it("xhigh stays xhigh when new model supports xhigh", () => {
		expect(clampWithAvailableLevels("xhigh", THINKING_LEVELS_WITH_XHIGH)).toBe("xhigh");
	});
});

describe("clampThinkingLevelToModel covers real-world model switches", () => {
	it("max -> an xhigh-only OpenAI model clamps to xhigh", () => {
		expect(clampThinkingLevelToModel("max", openaiXhighCeiling())).toBe("xhigh");
	});

	it("max -> an Anthropic model with basic reasoning clamps to high", () => {
		expect(clampThinkingLevelToModel("max", anthropicHighCeiling())).toBe("high");
	});

	it("max -> an Anthropic model with native max and no xhigh preserves max", () => {
		expect(clampThinkingLevelToModel("max", anthropicLegacyMax())).toBe("max");
	});
});
