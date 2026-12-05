import { createServer, type Server } from "node:http";
import { crc32 } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel } from "../src/compat.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// senpi#3399: Bedrock Converse never reports a reasoning token count, and Claude on
// Bedrock streams its reasoning as a summary (thinking.display "summarized" is the
// adapter's documented default). The adapter knows the display mode from the request
// it built, so it stamps usage.reasoningSummarized for Claude replies whose thinking
// streamed; non-Anthropic models stream raw reasoning, which is not a summary.
// The replies come from a local endpoint speaking the Converse event stream, so the
// real SDK client decodes them.

type StreamEvent = readonly [eventType: string, body: unknown];

/** One `application/vnd.amazon.eventstream` frame: prelude, string headers, JSON payload, CRC32s. */
function eventFrame([eventType, body]: StreamEvent): Buffer {
	const headers = Buffer.concat(
		Object.entries({ ":event-type": eventType, ":content-type": "application/json", ":message-type": "event" }).map(
			([name, value]) => {
				const nameBytes = Buffer.from(name);
				const valueBytes = Buffer.from(value);
				// Header value type 7 is a string with a 16-bit length.
				const typeAndLength = Buffer.alloc(3);
				typeAndLength.writeUInt8(7, 0);
				typeAndLength.writeUInt16BE(valueBytes.byteLength, 1);
				return Buffer.concat([Buffer.from([nameBytes.byteLength]), nameBytes, typeAndLength, valueBytes]);
			},
		),
	);
	const payload = Buffer.from(JSON.stringify(body));
	const prelude = Buffer.alloc(12);
	prelude.writeUInt32BE(12 + headers.byteLength + payload.byteLength + 4, 0);
	prelude.writeUInt32BE(headers.byteLength, 4);
	prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8);
	const message = Buffer.concat([prelude, headers, payload]);
	const trailer = Buffer.alloc(4);
	trailer.writeUInt32BE(crc32(message), 0);
	return Buffer.concat([message, trailer]);
}

let server: Server | undefined;

afterEach(async () => {
	if (!server) return;
	await new Promise<void>((resolve, reject) => {
		server?.close((error) => (error ? reject(error) : resolve()));
	});
	server = undefined;
});

/** Serves `events` as the reply to every Converse stream request; resolves to the endpoint's base URL. */
async function startConverseStreamServer(events: readonly StreamEvent[]): Promise<string> {
	server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
		res.end(Buffer.concat(events.map(eventFrame)));
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP test server address");
	return `http://127.0.0.1:${address.port}`;
}

function claudeOnBedrock(): Model<"bedrock-converse-stream"> {
	const baseModel = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
	return {
		...baseModel,
		id: "global.anthropic.claude-opus-4-8-v1",
		name: "Claude Opus 4.8 (Global)",
	};
}

const gptOnBedrock: Model<"bedrock-converse-stream"> = {
	id: "global.openai.gpt-5.6-terra",
	name: "GPT-5.6 Terra (Global)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.ap-northeast-1.amazonaws.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

/** Claude on Bedrock: a streamed reasoning summary, then the answer. */
function summarizedReasoningEvents(): StreamEvent[] {
	return [
		["messageStart", { role: "assistant" }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "condensed plan" } } }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { signature: "sig" } } }],
		["contentBlockStop", { contentBlockIndex: 0 }],
		["contentBlockDelta", { contentBlockIndex: 1, delta: { text: "done" } }],
		["contentBlockStop", { contentBlockIndex: 1 }],
		["messageStop", { stopReason: "end_turn" }],
		// Converse reports no reasoning token breakdown: outputTokens bills the thinking too.
		["metadata", { usage: { inputTokens: 1, outputTokens: 3_400, totalTokens: 3_401 }, metrics: { latencyMs: 1 } }],
	];
}

/** A model served by the local endpoint; auth is skipped and HTTP/1.1 forced, as the endpoint speaks plain HTTP. */
async function servedBy(model: Model<"bedrock-converse-stream">): Promise<Model<"bedrock-converse-stream">> {
	return { ...model, baseUrl: await startConverseStreamServer(summarizedReasoningEvents()) };
}

const servedOptions = {
	reasoning: "high",
	cacheRetention: "none",
	env: { AWS_BEDROCK_FORCE_HTTP1: "1", AWS_BEDROCK_SKIP_AUTH: "1" },
} as const;

const helloContext = () => normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });

describe("Bedrock summarized thinking usage marker (senpi#3399)", () => {
	it("stamps usage.reasoningSummarized for Claude reasoning that streamed as a summary", async () => {
		const response = await streamBedrock(await servedBy(claudeOnBedrock()), helloContext(), servedOptions).result();

		expect(response.stopReason, response.errorMessage).not.toBe("error");
		expect(response.usage.reasoning).toBeUndefined();
		expect(response.usage.reasoningSummarized).toBe(true);
	});

	it("does not stamp the marker for a non-Anthropic model streaming raw reasoning", async () => {
		const response = await streamBedrock(await servedBy(gptOnBedrock), helloContext(), servedOptions).result();

		expect(response.stopReason, response.errorMessage).not.toBe("error");
		expect(response.usage.reasoningSummarized).toBeUndefined();
	});
});
