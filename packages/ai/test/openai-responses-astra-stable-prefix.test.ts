import { describe, expect, it } from "vitest";
import { getModel, streamSimple } from "../src/compat.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";

// senpi#8569: on the raw Responses API, gpt-6.2-astra read 0 cached tokens every turn when the
// system prompt was top-level `instructions`, and reused the prefix only when it was a leading
// `developer` input item. This guards the request shape that cached: the system prompt stays a
// leading developer message (never `instructions`) and the request prefix is append-only.

type Payload = { instructions?: unknown; input?: unknown[] };

const systemPrompt = "Stable rules. ".repeat(400);

function assistantReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-6.2-astra",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

async function capturePayload(model: Model<"openai-responses">, context: Context): Promise<Payload> {
	let payload: Payload | undefined;
	await streamSimple(model, context, {
		apiKey: "test-key",
		reasoning: "medium",
		onPayload: (body) => {
			payload = body as Payload;
			throw new Error("payload captured");
		},
	}).result();
	if (payload === undefined) throw new Error("no payload captured");
	return payload;
}

describe("OpenAI Responses reasoning-model system prompt placement (senpi#8569)", () => {
	const model = getModel("openai", "gpt-6.2-astra");
	const turn1: Context = { systemPrompt, messages: [{ role: "user", content: "first question", timestamp: 1 }] };
	const turn2: Context = {
		systemPrompt,
		messages: [
			...turn1.messages,
			assistantReply("first answer"),
			{ role: "user", content: "second question", timestamp: 3 },
		],
	};

	it("sends the system prompt as a leading developer message, never as top-level instructions", async () => {
		const payload = await capturePayload(model, turn1);
		expect(payload.instructions).toBeUndefined();
		expect(payload.input?.[0]).toMatchObject({ role: "developer" });
		expect(JSON.stringify(payload.input?.[0])).toContain(systemPrompt.trim());
	});

	it("keeps the previous turn's input as a byte-identical prefix of the next turn", async () => {
		const first = await capturePayload(model, turn1);
		const second = await capturePayload(model, turn2);
		const firstInput = first.input ?? [];
		expect(second.input?.length).toBeGreaterThan(firstInput.length);
		expect(JSON.stringify(second.input?.slice(0, firstInput.length))).toBe(JSON.stringify(firstInput));
	});
});
