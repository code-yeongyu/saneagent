import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { builtinExtensions } from "../../src/core/extensions/builtin/index.ts";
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
		const resources = await createTestExtensionsResult(
			builtinExtensions.map(({ id, factory }) => ({ path: `<builtin:${id}>`, factory })),
			cwd,
		);
		for (const ext of resources.extensions) {
			for (const { definition } of ext.tools.values()) {
				if (definition.exposure !== "model-only" && definition.exposure !== "hidden") names.add(definition.name);
			}
			ext.tools.clear();
			// Keep the real hook registrations and their identities; don't boot unrelated session services.
			for (const event of ext.handlers.keys())
				if (event !== "tool_call" && event !== "tool_result") ext.handlers.delete(event);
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
						content: [{ type: "text", text: `${name}:${args.path}` }],
						details: {},
					}),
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
			await harness.session.bindExtensions({});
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
			const hooks = harness.eventsOfType("tool_hook_status").filter((event) => event.phase === "start");
			const trace = (id: string) =>
				hooks.filter((event) => event.toolCallId === id).map((event) => [event.hookName, event.extensionPath]);
			const differences: string[] = [];
			for (const name of names) {
				const direct = results.find((msg) => msg.toolCallId === `direct-${name}`);
				const child = nested?.find((call) => call.name === name);
				if (!direct || !child || !observed.has(name)) throw new Error(`unexercised tool: ${name}`);
				expect(direct.isError, name).toBe(false);
				expect(child.status, name).toBe("ok");
				const before = trace(direct.toolCallId);
				expect(
					before.map(([phase]) => phase),
					name,
				).toContain("PreToolUse");
				expect(
					before.map(([phase]) => phase),
					name,
				).toContain("PostToolUse");
				if (JSON.stringify(before) !== JSON.stringify(trace(child.id))) differences.push(`${name}:hooks`);
				if (JSON.stringify(direct.content) !== observed.get(name)) differences.push(`${name}:content`);
			}
			expect(differences.sort()).toEqual(exceptions);
		} finally {
			harness.cleanup();
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
