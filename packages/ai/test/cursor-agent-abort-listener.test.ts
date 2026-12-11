import { getEventListeners } from "node:events";
import * as http2 from "node:http2";
import { create, toBinary } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it } from "vitest";
import { AgentServerMessageSchema } from "../src/api/cursor-agent/gen/agent_pb.ts";
import { frameConnectMessage, stream as streamCursorAgent } from "../src/api/cursor-agent.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// senpi#8522: every Cursor attempt added an abort listener to the caller's signal and never removed it, so a signal that
// outlives one request kept each finished attempt's HTTP/2 closure.

let server: http2.Http2Server | undefined;

afterEach(async () => {
	const closing = server;
	server = undefined;
	if (closing) await new Promise<void>((resolve) => closing.close(() => resolve()));
});

async function serveTurnEnded(): Promise<string> {
	const turnEnded = frameConnectMessage(
		toBinary(
			AgentServerMessageSchema,
			create(AgentServerMessageSchema, {
				message: { case: "interactionUpdate", value: { message: { case: "turnEnded", value: {} } } },
			}),
		),
	);
	const created = http2.createServer();
	server = created;
	created.on("stream", (stream: http2.ServerHttp2Stream) => {
		stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
		stream.end(turnEnded);
	});
	await new Promise<void>((resolve) => created.listen(0, "127.0.0.1", resolve));
	const address = created.address();
	if (!address || typeof address === "string") throw new Error("no port");
	return `http://127.0.0.1:${address.port}`;
}

describe("Cursor attempt abort listener", () => {
	it("removes each attempt's abort listener from a signal that outlives the requests", async () => {
		const model: Model<"cursor-agent"> = {
			id: "composer-2",
			name: "fixture",
			api: "cursor-agent",
			provider: "cursor",
			baseUrl: await serveTurnEnded(),
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
		};
		const context = normalizeContext({ messages: [{ role: "user", content: "fixture", timestamp: 1 }] });
		const caller = new AbortController();
		for (let index = 0; index < 5; index++) {
			const result = await streamCursorAgent(model, context, {
				apiKey: "test-token",
				conversationId: `abort-listener-${index}`,
				signal: caller.signal,
			}).result();
			expect(result.stopReason).toBe("stop");
		}
		expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
	});
});
