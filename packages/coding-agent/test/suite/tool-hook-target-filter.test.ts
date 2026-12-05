import { expect, it, vi } from "vitest";
import { createHarness } from "./harness.ts";

it("does no handler, context or lifecycle work for 50 unrelated registrations", async () => {
	let calls = 0;
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				for (let i = 0; i < 25; i++) {
					pi.on(
						"tool_call",
						() => {
							calls++;
						},
						{ tools: ["write"] },
					);
					pi.on(
						"tool_result",
						() => {
							calls++;
						},
						{ tools: ["write"] },
					);
				}
			},
		],
	});
	try {
		const runner = harness.getExtensionRunner();
		const context = vi.spyOn(runner, "createContext");
		const dispatch = async (name: "read" | "write") => {
			const base = {
				toolCallId: `parent/${name}`,
				parentToolCallId: "parent",
				toolName: name,
				input: { path: "fixture", content: "text" },
			};
			await runner.emitToolCall({ ...base, type: "tool_call" });
			await runner.emitToolResult({ ...base, type: "tool_result", content: [], isError: false, details: {} });
		};
		await dispatch("read");
		expect({
			calls,
			contexts: context.mock.calls.length,
			events: harness.eventsOfType("tool_hook_status").length,
		}).toEqual({ calls: 0, contexts: 0, events: 0 });
		await dispatch("write");
		expect(calls).toBe(50);
		expect(context).toHaveBeenCalledTimes(50);
		expect(harness.eventsOfType("tool_hook_status")).toHaveLength(100);
	} finally {
		harness.cleanup();
	}
});
