import { describe, expect, it } from "vitest";
import { getBuiltinModels } from "../src/providers/all.ts";
import { supportsXhigh } from "../src/models.ts";
import "../src/providers/register-builtins.ts";
import { streamSimple } from "../src/stream.ts";
import type { Context, Model } from "../src/types.ts";
import { catalogModel } from "./catalog-models.ts";

interface AnthropicThinkingPayload {
	thinking?: { type: string; budget_tokens?: number; display?: string };
	output_config?: { effort?: string };
}

function makePayloadCaptureContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

async function capturePayloadWithReasoning(
	model: Model<"anthropic-messages">,
	reasoning: "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | undefined,
): Promise<AnthropicThinkingPayload> {
	let capturedPayload: AnthropicThinkingPayload | undefined;
	const payloadCaptureModel: Model<"anthropic-messages"> = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	};

	const s = streamSimple(payloadCaptureModel, makePayloadCaptureContext(), {
		apiKey: "fake-key",
		reasoning,
		onPayload: (payload) => {
			capturedPayload = payload as AnthropicThinkingPayload;
			return payload;
		},
	});

	await s.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

// Picked by capability so the daily catalog refresh can retire ids without breaking the suite
// (senpi#2584): an Opus with the native xhigh effort tier (Opus 4.7 today), an adaptive model whose
// ladder tops out at max (Opus/Sonnet 4.6), and a reasoning model on budget-based thinking.
const nativeXhighOpus = catalogModel(
	"anthropic",
	"anthropic-messages",
	(m) =>
		m.id.includes("opus") &&
		m.thinkingLevelMap?.xhigh === "xhigh" &&
		m.compat?.forceAdaptiveThinking === true &&
		m.compat.supportsMidConvoEffort !== true &&
		m.compat.supportsDisabledThinking !== false,
	"Opus with native xhigh that can disable thinking",
);
const maxOnlyAdaptiveOpus = catalogModel(
	"anthropic",
	"anthropic-messages",
	(m) =>
		m.id.includes("opus") &&
		m.compat?.forceAdaptiveThinking === true &&
		m.thinkingLevelMap?.max === "max" &&
		m.thinkingLevelMap.xhigh === undefined,
	"adaptive Opus without native xhigh",
);
const budgetThinkingModel = catalogModel(
	"anthropic",
	"anthropic-messages",
	(m) => m.reasoning && m.thinkingLevelMap === undefined && m.compat?.forceAdaptiveThinking === undefined,
	"reasoning model on budget-based thinking",
);

describe("native-xhigh Claude Opus model catalog", () => {
	it("exposes a native-xhigh Opus on the anthropic provider with 1M context and 128k max tokens", () => {
		expect(nativeXhighOpus.reasoning).toBe(true);
		expect(nativeXhighOpus.contextWindow).toBe(1_000_000);
		expect(nativeXhighOpus.maxTokens).toBe(128_000);
	});

	it("exposes Bedrock cross-region profiles (us, eu, global) of the same Opus", () => {
		const bedrockIds = new Set(getBuiltinModels("amazon-bedrock").map((model) => model.id));
		for (const region of ["us", "eu", "global"]) {
			expect(bedrockIds).toContain(`${region}.anthropic.${nativeXhighOpus.id}`);
		}
	});
});

describe("supportsXhigh for a native-xhigh Opus", () => {
	it("returns true", () => {
		expect(supportsXhigh(nativeXhighOpus)).toBe(true);
	});
});

describe("Anthropic adaptive thinking for a native-xhigh Opus", () => {
	it("maps reasoning=xhigh to adaptive effort=xhigh", async () => {
		const payload = await capturePayloadWithReasoning(nativeXhighOpus, "xhigh");
		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "xhigh" });
	});

	it("maps reasoning=high to adaptive effort=high", async () => {
		const payload = await capturePayloadWithReasoning(nativeXhighOpus, "high");
		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("disables thinking when no reasoning provided", async () => {
		const payload = await capturePayloadWithReasoning(nativeXhighOpus, undefined);
		expect(payload.thinking).toEqual({ type: "disabled" });
		expect(payload.output_config).toBeUndefined();
	});
});

describe("Anthropic adaptive Opus without native xhigh keeps mapping xhigh to effort=max", () => {
	it("still maps xhigh to max", async () => {
		const payload = await capturePayloadWithReasoning(maxOnlyAdaptiveOpus, "xhigh");
		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "max" });
	});
});

describe("Anthropic native max effort", () => {
	it("maps reasoning=max to adaptive effort=max on a native-xhigh Opus", async () => {
		const payload = await capturePayloadWithReasoning(nativeXhighOpus, "max");
		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "max" });
	});

	it("maps reasoning=max to adaptive effort=max on an adaptive Opus without native xhigh (legacy parity)", async () => {
		const payload = await capturePayloadWithReasoning(maxOnlyAdaptiveOpus, "max");
		expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.output_config).toEqual({ effort: "max" });
	});

	it("clamps reasoning=max to budget-based thinking on non-adaptive Anthropic models", async () => {
		const payload = await capturePayloadWithReasoning(budgetThinkingModel, "max");
		expect(payload.thinking?.type).toBe("enabled");
		expect(payload.output_config).toBeUndefined();
	});
});
