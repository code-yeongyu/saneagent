import { type AssistantMessage, fauxAssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AssistantMessageEventStream } from "../../ai/src/utils/event-stream.ts";
import { Agent } from "../src/agent.ts";
import type { AgentEvent } from "../src/types.ts";

const usage = (input: number, output: number): Usage => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/**
 * A provider that, like openai-completions with include_usage, pushes every content event of a turn and only then
 * receives the usage chunk. All of it is pushed before the loop reads the first event, so the shared partial already
 * holds the final usage when the loop emits the earlier events.
 */
function lateUsageStream(update: (output: AssistantMessage) => void): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const output: AssistantMessage = { ...fauxAssistantMessage(""), content: [], usage: usage(0, 0) };
	stream.push({ type: "start", partial: output });
	output.content.push({ type: "text", text: "" });
	stream.push({ type: "text_start", contentIndex: 0, partial: output });
	output.content[0] = { type: "text", text: "hi" };
	stream.push({ type: "text_delta", contentIndex: 0, delta: "hi", partial: output });
	update(output);
	stream.push({ type: "done", reason: "stop", message: output });
	return stream;
}

async function emittedUsage(update: (output: AssistantMessage) => void) {
	const agent = new Agent({ streamFn: () => lateUsageStream(update) });
	const seen: Array<{ type: string; total: number }> = [];
	agent.subscribe((event: AgentEvent) => {
		if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
			if (event.message.role === "assistant")
				seen.push({ type: event.type, total: event.message.usage.totalTokens });
		}
	});
	await agent.prompt("go");
	return seen;
}

// senpi#8230: an emitted event reports the usage as of its own chunk, not whatever the provider wrote afterwards.
describe("assistant events carry the usage as of their own push", () => {
	it.each([
		["replaced", (output: AssistantMessage) => void (output.usage = usage(1, 1))],
		["mutated in place", (output: AssistantMessage) => void Object.assign(output.usage, usage(1, 1))],
	])("keeps earlier events stable when the provider's usage is %s later", async (_label, update) => {
		expect(await emittedUsage(update)).toEqual([
			{ type: "message_start", total: 0 },
			{ type: "message_update", total: 0 },
			{ type: "message_update", total: 0 },
			{ type: "message_end", total: 2 },
		]);
	});
});
