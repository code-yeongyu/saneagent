import type { AssistantMessage, AssistantMessageEvent, Model } from "@earendil-works/pi-ai";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { AssistantMessageEventStream } from "../../ai/src/utils/event-stream.ts";
import { Agent } from "../src/index.ts";

/**
 * oh-my-openagent#16561: a streamed provider event must be collectable once the loop consumed it, while the run's abort
 * signal is still live. Racing every read against one long-lived abort promise left a reaction (and the event it
 * resolved with) on that promise per event, so an RPC host's memory grew with every event of a long turn.
 */

function collectGarbage(): void {
	const bun = Reflect.get(globalThis, "Bun");
	if (typeof bun === "object" && bun !== null) {
		Reflect.get(bun, "gc").call(bun, true);
		return;
	}
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
}

const target: Model<"openai-completions"> = {
	id: "fixture",
	name: "fixture",
	api: "openai-completions",
	provider: "fixture",
	baseUrl: "http://127.0.0.1:1",
	reasoning: false,
	input: ["text"],
	contextWindow: 100000,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function message(): AssistantMessage {
	return {
		role: "assistant",
		api: target.api,
		provider: target.provider,
		model: target.id,
		content: [{ type: "text", text: "" }],
		timestamp: 1,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

describe("streamed event retention (oh-my-openagent#16561)", () => {
	it("releases a consumed event while the turn keeps streaming", async () => {
		const stream = new AssistantMessageEventStream();
		const agent = new Agent({ initialState: { model: target }, streamFn: () => stream });
		let consumed = 0;
		const waiters: Array<{ count: number; resolve: () => void }> = [];
		agent.subscribe((event) => {
			if (event.type !== "message_update") return;
			consumed++;
			for (const waiter of waiters.filter((entry) => entry.count <= consumed)) waiter.resolve();
		});
		const reached = (count: number) =>
			new Promise<void>((resolve) => {
				if (consumed >= count) resolve();
				else waiters.push({ count, resolve });
			});
		const running = agent.prompt("fixture");
		const partial = message();
		stream.push({ type: "start", partial });
		const pushTracked = (): WeakRef<AssistantMessageEvent> => {
			const event: AssistantMessageEvent = { type: "text_delta", contentIndex: 0, delta: "a", partial };
			stream.push(event);
			return new WeakRef(event);
		};
		const first = pushTracked();
		await reached(1);
		// More than the event queue keeps of consumed entries before it compacts (`EventStream.#dequeue`).
		for (let index = 0; index < 3000; index++) {
			stream.push({ type: "text_delta", contentIndex: 0, delta: "b", partial });
		}
		await reached(3001);
		// A WeakRef keeps its target alive until the job that created it ends.
		await new Promise((resolve) => setTimeout(resolve, 0));
		collectGarbage();
		collectGarbage();
		expect(first.deref()).toBeUndefined();
		stream.push({ type: "done", reason: "stop", message: partial });
		stream.end(partial);
		await running;
	});
});
