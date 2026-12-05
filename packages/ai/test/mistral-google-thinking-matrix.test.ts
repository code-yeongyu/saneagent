import { describe, expect, it } from "vitest";
import { usesGoogleThinkingLevel } from "../src/api/google-shared.ts";
import { streamSimple } from "../src/compat.ts";
import type { Context, Model, SimpleStreamOptions } from "../src/types.ts";
import { catalogModel } from "./catalog-models.ts";

/**
 * Task-12 wire audit: adapter x thinking-level matrix.
 *
 * `reasoning` is typed as ThinkingLevel (no "off"), but the agent layer and
 * extension hosts can hand a runtime "off" through (clampThinkingLevel accepts
 * ModelThinkingLevel explicitly). These tests pin the exact wire fields for
 * every level, and prove that a runtime thinking-OFF request can never fall
 * through to an enabled/high reasoning wire form.
 */

type RuntimeReasoning = NonNullable<SimpleStreamOptions["reasoning"]>;
const RUNTIME_OFF = "off" as unknown as RuntimeReasoning;

interface MistralWirePayload {
	promptMode?: "reasoning";
	reasoningEffort?: "none" | "high";
}

interface GoogleWirePayload {
	model?: string;
	config?: {
		thinkingConfig?: Record<string, unknown>;
	};
}

type GoogleApi = "google-generative-ai" | "google-vertex";

/** A Mistral effort model whose map offers only `none` and `high` (the two-state wire effort). */
const twoStateEffortModel = () =>
	catalogModel(
		"mistral",
		"mistral-conversations",
		(model) =>
			model.thinkingLevelMap?.off === "none" &&
			model.thinkingLevelMap.high === "high" &&
			model.thinkingLevelMap.minimal === null &&
			model.thinkingLevelMap.low === null &&
			model.thinkingLevelMap.medium === null,
		"two-state (none/high) reasoning effort",
	);

/** A Gemini on the token-budget control whose Flash budget table applies. */
const budgetFlashModel = () =>
	catalogModel(
		"google",
		"google-generative-ai",
		(model) => model.reasoning && !usesGoogleThinkingLevel(model) && model.id.includes("flash"),
		"budget-controlled Flash",
	);

/** A Gemini on the discrete thinkingLevel control that offers a MINIMAL tier (Gemini 3 Flash shape). */
function minimalLevelModel<TApi extends GoogleApi>(provider: "google" | "google-vertex", api: TApi): Model<TApi> {
	return catalogModel(
		provider,
		api,
		(model) =>
			usesGoogleThinkingLevel(model) &&
			model.thinkingLevelMap?.minimal === "minimal" &&
			model.thinkingLevelMap.medium === "medium",
		"thinkingLevel control with a minimal tier",
	);
}

/** A Gemini on the discrete thinkingLevel control whose lowest tier is LOW (Gemini 3.1 Pro shape). */
function lowFloorLevelModel<TApi extends GoogleApi>(provider: "google" | "google-vertex", api: TApi): Model<TApi> {
	return catalogModel(
		provider,
		api,
		(model) =>
			usesGoogleThinkingLevel(model) &&
			model.thinkingLevelMap?.minimal === null &&
			model.thinkingLevelMap.low === "low" &&
			model.thinkingLevelMap.high === "high",
		"thinkingLevel control without a minimal tier",
	);
}

function makeContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

async function captureMistralPayload(
	model: Model<"mistral-conversations">,
	options?: SimpleStreamOptions,
): Promise<MistralWirePayload> {
	let captured: MistralWirePayload | undefined;
	const stream = streamSimple({ ...model, baseUrl: "http://127.0.0.1:9" }, makeContext(), {
		...options,
		apiKey: "fake-key",
		onPayload: (payload) => {
			captured = payload as MistralWirePayload;
			return payload;
		},
	});
	await stream.result();
	if (!captured) throw new Error("Expected Mistral payload to be captured before request failure");
	return captured;
}

async function captureGooglePayload<TApi extends "google-generative-ai" | "google-vertex">(
	model: Model<TApi>,
	options?: SimpleStreamOptions,
): Promise<GoogleWirePayload> {
	let captured: GoogleWirePayload | undefined;
	const stream = streamSimple({ ...model, baseUrl: "http://127.0.0.1:9" } as Model<TApi>, makeContext(), {
		...options,
		apiKey: "fake-key",
		onPayload: (payload) => {
			captured = payload as GoogleWirePayload;
			return payload;
		},
	});
	await stream.result();
	if (!captured) throw new Error("Expected Google payload to be captured before request failure");
	return captured;
}

describe("Mistral thinking-off wire audit", () => {
	it("explicit runtime off sends the disabled effort for effort models", async () => {
		const payload = await captureMistralPayload(twoStateEffortModel(), {
			reasoning: RUNTIME_OFF,
		});

		// Upstream reasoning_effort "none" is the adopted thinking-off wire form (decisions.md L2f).
		expect(payload.reasoningEffort).toBe("none");
		expect(payload.promptMode).toBeUndefined();
	});

	it("explicit runtime off omits reasoning controls for prompt-mode models", async () => {
		// A prompt-mode model is a reasoning model without an effort map. The catalog's reasoning entries now
		// carry one, so drop it to keep this adapter path covered (custom models.json entries still take it).
		const { thinkingLevelMap: _effortMap, ...promptModeModel } = catalogModel(
			"mistral",
			"mistral-conversations",
			(model) => model.reasoning,
			"reasoning",
		);
		const payload = await captureMistralPayload(promptModeModel, {
			reasoning: RUNTIME_OFF,
		});

		expect(payload.reasoningEffort).toBeUndefined();
		expect(payload.promptMode).toBeUndefined();
	});

	it("maps every enabled level onto the two-state wire effort", async () => {
		for (const level of ["minimal", "low", "medium", "high"] as const) {
			const payload = await captureMistralPayload(twoStateEffortModel(), {
				reasoning: level,
			});
			expect(payload.reasoningEffort).toBe("high");
			expect(payload.promptMode).toBeUndefined();
		}
	});
});

describe("Google Generative AI thinking-off wire audit", () => {
	it("explicit runtime off disables thinking via thinkingBudget 0 for budget-controlled Gemini", async () => {
		const payload = await captureGooglePayload(budgetFlashModel(), {
			reasoning: RUNTIME_OFF,
		});

		expect(payload.config?.thinkingConfig).toEqual({ thinkingBudget: 0 });
	});

	it("explicit runtime off floors a minimal-tier Gemini at MINIMAL without includeThoughts", async () => {
		const payload = await captureGooglePayload(minimalLevelModel("google", "google-generative-ai"), {
			reasoning: RUNTIME_OFF,
		});

		expect(payload.config?.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });
	});

	it("explicit runtime off floors a low-floor Gemini at LOW without includeThoughts", async () => {
		const payload = await captureGooglePayload(lowFloorLevelModel("google", "google-generative-ai"), {
			reasoning: RUNTIME_OFF,
		});

		expect(payload.config?.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
	});

	it("maps medium to thinkingLevel MEDIUM for a minimal-tier Gemini", async () => {
		const payload = await captureGooglePayload(minimalLevelModel("google", "google-generative-ai"), {
			reasoning: "medium",
		});

		expect(payload.config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "MEDIUM" });
	});

	it("maps low to thinkingBudget 2048 for budget-controlled Flash", async () => {
		const payload = await captureGooglePayload(budgetFlashModel(), { reasoning: "low" });

		expect(payload.config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 2048 });
	});

	it("clamps unsupported xhigh down to the high budget for budget-controlled Flash", async () => {
		const payload = await captureGooglePayload(budgetFlashModel(), { reasoning: "xhigh" });

		expect(payload.config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 24576 });
	});
});

describe("Google Vertex thinking-off wire audit", () => {
	it("explicit runtime off disables thinking via thinkingBudget 0 for budget-controlled Gemini", async () => {
		// Vertex no longer lists a budget-controlled Gemini; a models.json row of that family still takes this
		// path, and the control is chosen from the id, so a Vertex row renamed to that family stands in.
		const { thinkingLevelMap: _levelMap, ...vertexRow } = minimalLevelModel("google-vertex", "google-vertex");
		const budgetModel: Model<"google-vertex"> = { ...vertexRow, id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" };
		const payload = await captureGooglePayload(budgetModel, {
			reasoning: RUNTIME_OFF,
		});

		expect(payload.config?.thinkingConfig).toEqual({ thinkingBudget: 0 });
	});

	it("explicit runtime off floors a minimal-tier Gemini at MINIMAL without includeThoughts", async () => {
		const payload = await captureGooglePayload(minimalLevelModel("google-vertex", "google-vertex"), {
			reasoning: RUNTIME_OFF,
		});

		expect(payload.config?.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });
	});

	it("explicit runtime off floors a low-floor Gemini at LOW without includeThoughts", async () => {
		const payload = await captureGooglePayload(lowFloorLevelModel("google-vertex", "google-vertex"), {
			reasoning: RUNTIME_OFF,
		});

		expect(payload.config?.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
	});

	it("maps high to thinkingLevel HIGH for a low-floor Gemini", async () => {
		const payload = await captureGooglePayload(lowFloorLevelModel("google-vertex", "google-vertex"), {
			reasoning: "high",
		});

		expect(payload.config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
	});
});
