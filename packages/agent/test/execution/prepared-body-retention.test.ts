import type { AssistantMessage } from "@earendil-works/pi-ai";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { type PreparedBody, runBody } from "../../src/execution/prepared/executor-body.ts";
import type { AgentTool, AgentToolResult } from "../../src/types.ts";

// senpi#8522: a settled tool result must be collectable while the run's abort signal is still live. runBody raced every
// execution against an abort promise whose listener stayed on that signal, so the signal kept every result of the run.

function collectGarbage(): void {
	const bun = Reflect.get(globalThis, "Bun");
	if (typeof bun === "object" && bun !== null) {
		Reflect.get(bun, "gc").call(bun, true);
		return;
	}
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
}

const assistantMessage: AssistantMessage = {
	role: "assistant",
	api: "openai-completions",
	provider: "fixture",
	model: "fixture",
	content: [],
	timestamp: 1,
	stopReason: "toolUse",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

it("releases each settled tool result while the run signal stays live", async () => {
	const run = new AbortController();
	const results: WeakRef<AgentToolResult<unknown>>[] = [];
	const tool: AgentTool = {
		name: "echo",
		label: "echo",
		description: "fixture",
		parameters: Type.Object({}),
		execute: async () => {
			const result: AgentToolResult<unknown> = {
				content: [{ type: "text", text: "x".repeat(64 * 1024) }],
				details: {},
			};
			results.push(new WeakRef(result));
			return result;
		},
	};
	for (let index = 0; index < 40; index++) {
		const body: PreparedBody = {
			tool,
			toolCall: { type: "toolCall", id: `call-${index}`, name: "echo", arguments: {} },
			args: {},
			assistantMessage,
			context: { messages: [] },
		};
		await runBody(body, run.signal, () => {});
	}
	// A WeakRef keeps its target alive until the job that created it ends.
	await new Promise((resolve) => setImmediate(resolve));
	collectGarbage();
	collectGarbage();
	expect(results.filter((result) => result.deref() !== undefined)).toHaveLength(0);
	run.abort();
});
