import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { stream as codexStream } from "../src/api/openai-codex-responses.ts";
import { chatgptSubscriptionProvider } from "../src/providers/chatgpt-subscription.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// senpi#8569: GPT-6.2-generation models append top-level `instructions` after the input, so a
// system prompt sent there was re-read every turn (gpt-6.2-astra cached only the tools block).
// The prompt must be the leading developer input item, and each turn's input must start with the
// previous turn's input byte for byte.

type Body = { instructions?: unknown; input: unknown[] };

const systemPrompt = "Stable rules. ".repeat(400);
const fakeJwt = `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })).toString("base64url")}.x`;

function codexModel(id: string): Model<"openai-codex-responses"> {
	const found = chatgptSubscriptionProvider()
		.getModels()
		.find((candidate) => candidate.id === id);
	if (found?.api !== "openai-codex-responses") throw new Error(`fixture model ${id} is not on the Codex route`);
	return found as Model<"openai-codex-responses">;
}

function assistantReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-codex-responses",
		provider: "chatgpt-subscription",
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

async function captureBody(model: Model<"openai-codex-responses">, context: Context): Promise<Body> {
	let body: Body | undefined;
	const fetchStub: typeof fetch = async (_input, init) => {
		const raw = Buffer.from(await new Response(init?.body).arrayBuffer());
		const encoding = new Headers(init?.headers).get("content-encoding");
		const bytes = encoding === "zstd" ? zstdDecompressSync(raw) : encoding === "gzip" ? gunzipSync(raw) : raw;
		body = JSON.parse(bytes.toString("utf8")) as Body;
		return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n', {
			headers: { "content-type": "text/event-stream" },
		});
	};
	const result = await codexStream(model, normalizeContext(context), {
		apiKey: fakeJwt,
		fetch: fetchStub,
		transport: "sse",
		sessionId: "fixture-session",
		maxRetries: 0,
		reasoningEffort: "medium",
	}).result();
	if (body === undefined) throw new Error(`no request captured: ${result.errorMessage}`);
	return body;
}

const turn1: Context = { systemPrompt, messages: [{ role: "user", content: "first question", timestamp: 1 }] };
const turn2: Context = {
	systemPrompt,
	messages: [
		...turn1.messages,
		assistantReply("first answer"),
		{ role: "user", content: "second question", timestamp: 3 },
	],
};

describe.each(["gpt-6.2-astra", "gpt-6.1-sol"])("Codex system prompt placement for %s (senpi#8569)", (id) => {
	it("sends the system prompt as the leading developer input item, not as top-level instructions", async () => {
		const body = await captureBody(codexModel(id), turn1);
		expect(body.input[0]).toEqual({ role: "developer", content: systemPrompt });
		expect(body.instructions).toBe("");
	});

	it("keeps the previous turn's input as a byte-identical prefix of the next turn", async () => {
		const first = await captureBody(codexModel(id), turn1);
		const second = await captureBody(codexModel(id), turn2);
		expect(second.input.length).toBeGreaterThan(first.input.length);
		expect(JSON.stringify(second.input.slice(0, first.input.length))).toBe(JSON.stringify(first.input));
	});
});

it("keeps the default instructions when the context has no system prompt", async () => {
	const body = await captureBody(codexModel("gpt-6.2-astra"), {
		messages: [{ role: "user", content: "hi", timestamp: 1 }],
	});
	expect(body.instructions).toBe("You are a helpful assistant.");
	expect(body.input[0]).toMatchObject({ role: "user" });
});
