import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { builtinExtensions } from "../../src/core/extensions/builtin/index.ts";
import { createMcpExtension } from "../../src/core/extensions/builtin/mcp/index.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import { loadExtensionFromFactory } from "../../src/core/extensions/loader.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { createAllToolDefinitions } from "../../src/core/tools/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness } from "./harness.ts";
import exceptions from "./nested-hook-parity-allowlist.json" with { type: "json" };

// senpi#8072: dispatch the shipping hook functions, but never execute arbitrary tool bodies (some need
// credentials or a live service). The faux provider issues the direct calls and the outer driver call.
it("runs the same pre/post handlers in order and returns the same content for each nested tool", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "nested-parity-"));
	try {
		const names = new Set(Object.keys(createAllToolDefinitions(cwd)));
		const veto = "parity_veto";
		names.add(veto);
		const service = new McpService();
		const attach = vi.spyOn(service, "attachSession").mockImplementation(async () => {
			throw new Error("the parity suite must not connect to MCP servers");
		});
		const resources = await createTestExtensionsResult(
			builtinExtensions.map(({ id, factory }) => ({
				path: `<builtin:${id}>`,
				factory: id === "mcp" ? createMcpExtension(service) : factory,
			})),
			cwd,
		);
		for (const ext of resources.extensions) {
			for (const { definition } of ext.tools.values()) {
				if (definition.exposure !== "model-only" && definition.exposure !== "hidden") names.add(definition.name);
			}
			ext.tools.clear();
			// These services replace their first-use hooks or bind the session's authorizers at startup.
			const lifecycle = ["<builtin:mcp>", "<builtin:permission-system>", "<builtin:tool-search>"].includes(ext.path);
			for (const event of ext.handlers.keys()) {
				if (event === "tool_call" || event === "tool_result") continue;
				if (lifecycle && (event === "session_start" || event === "session_shutdown")) continue;
				ext.handlers.delete(event);
			}
		}
		const driver = "parity_driver";
		const observed = new Map<string, string>();
		const register: ExtensionFactory = (pi) => {
			for (const name of names)
				pi.registerTool({
					name,
					label: name,
					description: "Parity fixture",
					parameters: Type.Object({ path: Type.String() }),
					execute: async (_id, args) => ({
						content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }],
						details: {},
					}),
				});
			pi.on("tool_call", (event) => {
				if (event.toolName === veto) return { block: true, reason: "parity veto" };
			});
			pi.on("tool_result", (event) => {
				if (names.has(event.toolName)) return { content: [...event.content, { type: "text", text: "post" }] };
			});
			pi.registerTool({
				name: driver,
				label: driver,
				description: "Run nested tools",
				exposure: "model-only",
				parameters: Type.Object({}),
				execute: async (_id, _args, _signal, _update, ctx) => {
					for (const name of names) {
						const outcome = await ctx.executeTool(name, { path: "fixture.txt" });
						observed.set(name, JSON.stringify(outcome.result.content));
					}
					return { content: [], details: {} };
				},
			});
		};
		// Use the same loader runtime when registering fixtures so their ctx.executeTool is session-bound.
		if (!resources.eventBus) throw new Error("missing harness event bus");
		resources.extensions.push(
			await loadExtensionFromFactory(register, cwd, resources.eventBus, resources.runtime, "<parity>"),
		);
		const harness = await createHarness({
			cwd,
			resourceLoader: createTestResourceLoader({ extensionsResult: resources }),
		});
		try {
			await harness.session.bindExtensions({ sizesOnly: true });
			harness.session.setActiveToolsByName([...names, driver]);
			harness.agent.toolExecution = "sequential";
			harness.setResponses([
				fauxAssistantMessage(
					[...names].map((name) => fauxToolCall(name, { path: "fixture.txt" }, { id: `direct-${name}` })),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(fauxToolCall(driver, {}, { id: "nested" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("exercise registered tools");
			const results = harness.session.messages.filter((msg): msg is ToolResultMessage => msg.role === "toolResult");
			const nested = results.find((msg) => msg.toolName === driver)?.nestedCalls?.calls;
			expect(attach).not.toHaveBeenCalled();
			const hooks = harness.eventsOfType("tool_hook_status").filter((event) => event.phase === "end");
			const trace = (id: string) =>
				hooks
					.filter((event) => event.toolCallId === id)
					.map((event) => [event.hookName, event.extensionPath, event.status]);
			const differences: string[] = [];
			for (const name of names) {
				const direct = results.find((msg) => msg.toolCallId === `direct-${name}`);
				const child = nested?.find((call) => call.name === name);
				if (!direct || !child || !observed.has(name)) throw new Error(`unexercised tool: ${name}`);
				expect(direct.isError, name).toBe(name === veto);
				expect(child.status, name).toBe(name === veto ? "error" : "ok");
				const before = trace(direct.toolCallId);
				expect(
					before.map(([phase]) => phase),
					name,
				).toContain("PreToolUse");
				if (name === veto) {
					expect(before.at(-1)).toEqual(["PreToolUse", "<parity>", "blocked"]);
					expect(before.some(([phase]) => phase === "PostToolUse")).toBe(false);
					expect(JSON.stringify(direct.content)).toContain("parity veto");
				} else {
					expect(
						before.map(([phase]) => phase),
						name,
					).toContain("PostToolUse");
					expect(
						before.filter(([, , status]) => status !== "completed"),
						name,
					).toEqual([]);
				}
				if (JSON.stringify(before) !== JSON.stringify(trace(child.id))) differences.push(`${name}:hooks`);
				if (JSON.stringify(direct.content) !== observed.get(name)) differences.push(`${name}:content`);
			}
			expect(differences.sort()).toEqual(exceptions);
		} finally {
			try {
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				harness.cleanup();
			}
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
