import { describe, expect, it } from "vitest";
import { shouldWarnHighReasoning } from "../../src/core/high-reasoning-warning.ts";

const WARNED_ASTRA_IDS = [
	"gpt-6-astra",
	"gpt-6-astra-fast",
	"gpt-6-astra-pro",
	"openai/gpt-6-astra",
	"openai.gpt-6-astra",
	"openrouter/openai/gpt-6-astra-fast",
	"GPT-6-ASTRA",
	"gpt-6.0-astra",
	"gpt-6.1-astra",
	"openai-gpt-61-astra",
	"chatgpt-subscription/gpt-6.2-astra-ultrafast",
	"openai-gpt-62-astra-fast",
] as const;

const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

describe.each(WARNED_ASTRA_IDS)("Astra warning policy for %s", (id) => {
	it.each(EFFORTS)("warns only above high when effort is %s", (effort) => {
		// Given an Astra model variant and a selected effort.
		const model = { id };
		// When the existing warning policy is evaluated.
		const warns = shouldWarnHighReasoning(model, effort);
		// Then Astra warns at xhigh and max, and stays quiet at high and below.
		expect(warns).toBe(effort === "xhigh" || effort === "max");
	});
});

describe("Astra warning negative controls", () => {
	it.each([
		"gpt-6.3-astra",
		"openai/gpt-6.3-astra-fast",
		"chatgpt-subscription/gpt-6.3-astra-ultrafast",
		"openai-gpt-63-astra",
		"gpt-6.10-astra",
	])("does not extend the warning to later Astra versions: %s", (id) => {
		expect(shouldWarnHighReasoning({ id }, "xhigh")).toBe(false);
		expect(shouldWarnHighReasoning({ id }, "max")).toBe(false);
	});

	it.each(["gpt-6-astral", "gpt-6-astrafoo", "gpt-6", "gpt-6-luna", "gpt-5.6-astra", "upstage/solar-pro-3"])(
		"does not warn for unrelated model %s",
		(id) => {
			// Given a model outside the existing Sol and requested Astra families.
			const model = { id };
			// When either warning-level effort is selected, then no warning is requested.
			expect(shouldWarnHighReasoning(model, "xhigh")).toBe(false);
			expect(shouldWarnHighReasoning(model, "max")).toBe(false);
		},
	);
});
