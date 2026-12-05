import { describe, expect, it } from "vitest";
import "../src/providers/register-builtins.ts";
import { streamSimple } from "../src/stream.ts";
import type { Api, Context, Model } from "../src/types.ts";
import { catalogModel } from "./catalog-models.ts";

function makeContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

async function capturePayload<TApi extends Api>(
	model: Model<TApi>,
	extraBody: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
	let capturedPayload: Record<string, unknown> | undefined;
	const payloadCaptureModel = {
		...model,
		baseUrl: "http://127.0.0.1:9",
	} as Model<TApi>;

	const s = streamSimple(payloadCaptureModel, makeContext(), {
		apiKey: "fake-key",
		extraBody,
		onPayload: (payload) => {
			capturedPayload = payload as Record<string, unknown>;
			return payload;
		},
	});

	await s.result();

	if (!capturedPayload) {
		throw new Error("Expected payload to be captured before request failure");
	}

	return capturedPayload;
}

describe("Anthropic provider extraBody pass-through", () => {
	it("merges extraBody custom fields into request payload", async () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const payload = await capturePayload(model, {
			custom_field: "custom_value",
			nested: { deep: 42 },
		});

		expect(payload.custom_field).toBe("custom_value");
		expect(payload.nested).toEqual({ deep: 42 });
		expect(payload.model).toBe(model.id);
	});

	it("preserves provider-managed fields when extraBody attempts overrides", async () => {
		const model = catalogModel("anthropic", "anthropic-messages");
		const payload = await capturePayload(model, {
			model: "hijacked-model",
			messages: [{ role: "user", content: "injected" }],
			stream: false,
		});

		expect(payload.model).toBe(model.id);
		expect(payload.stream).toBe(true);
		expect(Array.isArray(payload.messages)).toBe(true);
		const messages = payload.messages as Array<{ role: string; content: unknown }>;
		expect(messages[0].role).toBe("user");
	});
});

describe("OpenAI Responses extraBody pass-through", () => {
	it("merges arbitrary custom extraBody fields into OpenAI Responses request", async () => {
		const model = catalogModel("openai", "openai-responses");
		const payload = await capturePayload(model, {
			x_vendor_experiment: "flag-a",
		});

		expect(payload.x_vendor_experiment).toBe("flag-a");
		expect(payload.model).toBe(model.id);
	});

	it("blocks extraBody from overriding prompt_cache_key and service_tier", async () => {
		const payload = await capturePayload(catalogModel("openai", "openai-responses"), {
			prompt_cache_key: "user-attempted-override",
			service_tier: "user-attempted-override",
		});

		expect(payload.prompt_cache_key).not.toBe("user-attempted-override");
		expect(payload.service_tier).not.toBe("user-attempted-override");
	});
});

describe("Anthropic extraBody reserved keys", () => {
	it("does not allow extraBody to overwrite metadata", async () => {
		const payload = await capturePayload(catalogModel("anthropic", "anthropic-messages"), {
			metadata: { user_id: "hacker" },
		});

		expect(payload.metadata).toBeUndefined();
	});

	it("allows extraBody custom anthropic_beta_feature_flag", async () => {
		const payload = await capturePayload(catalogModel("anthropic", "anthropic-messages"), {
			anthropic_beta_feature_flag: "xyz",
		});

		expect(payload.anthropic_beta_feature_flag).toBe("xyz");
	});
});

describe("Anthropic-compatible provider thinking controls", () => {
	it("omits explicit disabled thinking for Xiaomi MiMo", async () => {
		const model = catalogModel(
			"xiaomi",
			"openai-completions",
			(candidate) => candidate.compat?.supportsDisabledThinking === false,
			"rejects disabled thinking",
		);
		const payload = await capturePayload(model, undefined);

		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toBeUndefined();
	});

	it("keeps explicit disabled thinking for Anthropic Claude", async () => {
		const model = catalogModel(
			"anthropic",
			"anthropic-messages",
			(candidate) => candidate.reasoning && candidate.compat?.supportsDisabledThinking !== false,
			"reasoning that accepts disabled thinking",
		);
		const payload = await capturePayload(model, undefined);

		expect(payload.thinking).toEqual({ type: "disabled" });
	});
});
