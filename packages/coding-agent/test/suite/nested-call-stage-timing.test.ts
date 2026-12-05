import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { createHarness, getToolResult } from "./harness.ts";

// senpi#8072: only the real pipeline knows where validation, execution and result hooks end.
it("records stage durations and the five slowest hook runs on their own nested call", async () => {
	let ms = 0;
	const harness = await createHarness({
		initialActiveToolNames: [],
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "timed",
					label: "timed",
					description: "Test tool",
					parameters: Type.Object({}),
					execute: async () => {
						ms += 13;
						return { content: [], details: {} };
					},
				});
				pi.registerTool({
					name: "parent",
					label: "parent",
					description: "Calls test tools",
					parameters: Type.Object({}),
					execute: async (_id, _args, _signal, _update, ctx) => {
						await ctx.executeTool("timed", {});
						await ctx.executeTool("missing", {});
						return { content: [], details: {} };
					},
				});
			},
			...[1, 2, 3].map((delay) => ({
				name: `hook-${delay}`,
				factory(pi: import("../../src/core/extensions/types.ts").ExtensionAPI) {
					pi.on("tool_call", (event) => {
						if (event.toolName === "timed") ms += delay;
					});
					pi.on("tool_result", (event) => {
						if (event.toolName === "timed") ms += 2 * delay + 3;
					});
				},
			})),
		],
	});
	try {
		await harness.session.bindExtensions({});
		vi.spyOn(performance, "now").mockImplementation(() => ms);
		const epoch = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => epoch + ms);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("parent", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		expect(getToolResult(harness, "parent").nestedCalls?.calls).toMatchObject([
			{
				name: "timed",
				durationMs: 40,
				preflightMs: 6,
				executeMs: 13,
				afterMs: 21,
				slowestHandlers: [9, 7, 5, 3, 2].map((durationMs, index) => ({
					extensionPath: `<inline:hook-${[3, 2, 1, 3, 2][index]}>`,
					hookName: index < 3 ? "PostToolUse" : "PreToolUse",
					durationMs,
				})),
			},
			{ name: "missing", status: "error", preflightMs: 0, executeMs: 0, afterMs: 0, slowestHandlers: [] },
		]);
	} finally {
		vi.restoreAllMocks();
		harness.cleanup();
	}
});
