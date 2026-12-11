import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { runToolCall } from "../src/index.ts";
import type { AgentTool } from "../src/types.ts";

/**
 * senpi#8522, oh-my-openagent#16561: a tool call must not leave an abort listener on the run's signal once it settled.
 * A listener per call, never removed, kept each call's abort-release promise (and the race over its result) for the
 * whole run, so a long run's memory grew with every tool call.
 */

function liveListenerCount(signal: AbortSignal): () => number {
	const live = new Set<unknown>();
	const add = signal.addEventListener.bind(signal);
	const remove = signal.removeEventListener.bind(signal);
	signal.addEventListener = (type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown) => {
		if (type === "abort") live.add(listener);
		add(type, listener, options as AddEventListenerOptions);
	};
	signal.removeEventListener = (
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: unknown,
	) => {
		if (type === "abort") live.delete(listener);
		remove(type, listener, options as EventListenerOptions);
	};
	return () => live.size;
}

const assistantMessage: AssistantMessage = {
	role: "assistant",
	content: [],
	api: "openai-responses",
	provider: "openai",
	model: "mock",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: 1,
};

const echo: AgentTool<ReturnType<typeof Type.Object>> = {
	name: "echo",
	label: "echo",
	description: "echo",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
};

describe("tool abort listener retention (senpi#8522)", () => {
	it("leaves no abort listener on the run's signal after its tool calls settle", async () => {
		const controller = new AbortController();
		const listeners = liveListenerCount(controller.signal);
		for (let index = 0; index < 100; index++) {
			const outcome = await runToolCall(
				{ type: "toolCall", id: `call-${index}`, name: "echo", arguments: {} },
				{
					tools: [echo],
					assistantMessage,
					context: { systemPrompt: "", messages: [], tools: [echo] },
					signal: controller.signal,
				},
			);
			expect(outcome.isError).toBe(false);
		}
		expect(listeners()).toBe(0);
	});
});
