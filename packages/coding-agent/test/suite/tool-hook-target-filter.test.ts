import { expect, it, vi } from "vitest";
import bashTimeout from "../../src/core/extensions/builtin/bash-timeout/index.ts";
import goal from "../../src/core/extensions/builtin/goal/index.ts";
import applyPatch from "../../src/core/extensions/builtin/gpt-apply-patch/index.ts";
import { createMcpExtension } from "../../src/core/extensions/builtin/mcp/index.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import nestedAgents from "../../src/core/extensions/builtin/nested-agents-md/index.ts";
import { createHarness } from "./harness.ts";

it("runs each tool-specific builtin only for names it handles", async () => {
	const harness = await createHarness({
		extensionFactories: [
			{ name: "bash-timeout", factory: bashTimeout },
			{ name: "goal", factory: goal },
			{ name: "gpt-apply-patch", factory: applyPatch },
			{ name: "mcp", factory: createMcpExtension(new McpService()) },
			{ name: "nested-agents-md", factory: nestedAgents },
		],
	});
	try {
		await harness.session.bindExtensions({ sizesOnly: true });
		const runner = harness.getExtensionRunner();
		for (const [toolName, expected] of Object.entries({
			grep: [],
			glob: [],
			write: [],
			read: ["<inline:mcp>", "<inline:nested-agents-md>"],
			bash: ["<inline:bash-timeout>"],
			todo: ["<inline:goal>"],
			apply_patch: ["<inline:gpt-apply-patch>"],
		})) {
			const base = { toolCallId: `parent/${toolName}`, parentToolCallId: "parent", toolName, input: {} };
			await runner.emitToolCall({ ...base, type: "tool_call" });
			await runner.emitToolResult({ ...base, type: "tool_result", content: [], isError: false, details: {} });
			expect(
				harness
					.eventsOfType("tool_hook_status")
					.filter((e) => e.phase === "start" && e.toolCallId === base.toolCallId)
					.map((e) => e.extensionPath),
				toolName,
			).toEqual(expected);
		}
	} finally {
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
	}
});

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
