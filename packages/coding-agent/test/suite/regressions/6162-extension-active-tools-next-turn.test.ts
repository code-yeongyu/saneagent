import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { ExtensionContext } from "../../../src/core/extensions/types.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../../src/index.ts";
import { createHarness } from "../harness.ts";

function getProviderToolNames(context: TranscriptContext): string[] {
	return getCurrentTools(context.messages)
		.map((tool) => tool.name)
		.sort();
}

/** Register `switch_tools`, which swaps the active set to `after_switch` when executed. */
function registerSwitchTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "switch_tools",
		label: "Switch Tools",
		description: "Switch the active extension tool set",
		promptSnippet: "Switch to the next extension tool",
		// Described tools get no snippet line (senpi#5335); a guideline sentinel makes the prompt track the active set.
		promptGuidelines: ["SWITCH_TOOLS_GUIDELINE_SENTINEL"],
		parameters: Type.Object({}),
		execute: async () => {
			pi.setActiveTools(["after_switch"]);
			return { content: [{ type: "text", text: "switched" }], details: {} };
		},
	});
	pi.registerTool({
		name: "after_switch",
		label: "After Switch",
		description: "Tool that should be available after switching",
		promptSnippet: "Run after the active tool set changes",
		promptGuidelines: ["AFTER_SWITCH_GUIDELINE_SENTINEL"],
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "after" }], details: {} }),
	});
}

describe("extension active tools next-turn refresh", () => {
	// Regression #6162
	it("applies pi.setActiveTools before the next provider request in the same run", async () => {
		const harness = await createHarness({ extensionFactories: [registerSwitchTools] });

		try {
			harness.session.setActiveToolsByName(["switch_tools"]);

			const providerToolNames: string[][] = [];
			harness.setResponses([
				(context) => {
					providerToolNames.push(getProviderToolNames(context));
					return fauxAssistantMessage(fauxToolCall("switch_tools", {}), { stopReason: "toolUse" });
				},
				(context) => {
					providerToolNames.push(getProviderToolNames(context));
					return fauxAssistantMessage("done");
				},
			]);

			expect(harness.session.getActiveToolNames()).toEqual(["switch_tools"]);

			await harness.session.prompt("start");

			expect(harness.session.getActiveToolNames()).toEqual(["after_switch"]);
			expect(providerToolNames).toEqual([["switch_tools"], ["after_switch"]]);
		} finally {
			harness.cleanup();
		}
	});

	it("reports the refreshed system prompt during the run", async () => {
		const harness = await createHarness({ extensionFactories: [registerSwitchTools] });
		try {
			harness.session.setActiveToolsByName(["switch_tools"]);
			const providerPrompts: string[] = [];
			const sessionPrompts: string[] = [];
			harness.setResponses([
				(context) => {
					providerPrompts.push(getCurrentSystemPrompt(context.messages));
					sessionPrompts.push(harness.session.systemPrompt);
					return fauxAssistantMessage(fauxToolCall("switch_tools", {}), { stopReason: "toolUse" });
				},
				(context) => {
					providerPrompts.push(getCurrentSystemPrompt(context.messages));
					sessionPrompts.push(harness.session.systemPrompt);
					return fauxAssistantMessage("done");
				},
			]);

			await harness.session.prompt("start");

			expect(providerPrompts).toHaveLength(2);
			expect(providerPrompts[0]).not.toBe(providerPrompts[1]);
			expect(sessionPrompts).toEqual(providerPrompts);
		} finally {
			harness.cleanup();
		}
	});

	it("preserves before_agent_start system prompt overrides when tools change mid-run", async () => {
		const extensionFactories: ExtensionFactory[] = [
			(pi) => {
				pi.on("before_agent_start", async (event) => ({
					systemPrompt: `${event.systemPrompt}\n\nkeep this run override`,
				}));

				registerSwitchTools(pi);
			},
		];
		const harness = await createHarness({
			extensionFactories,
		});

		try {
			harness.session.setActiveToolsByName(["switch_tools"]);

			const providerSystemPrompts: string[] = [];
			const providerToolNames: string[][] = [];
			const captureSystemPrompt = (context: TranscriptContext): void => {
				providerSystemPrompts.push(getCurrentSystemPrompt(context.messages));
			};
			harness.setResponses([
				(context) => {
					captureSystemPrompt(context);
					providerToolNames.push(getProviderToolNames(context));
					return fauxAssistantMessage(fauxToolCall("switch_tools", {}), { stopReason: "toolUse" });
				},
				(context) => {
					captureSystemPrompt(context);
					providerToolNames.push(getProviderToolNames(context));
					return fauxAssistantMessage("done");
				},
			]);

			await harness.session.prompt("start");

			expect(providerToolNames).toEqual([["switch_tools"], ["after_switch"]]);
			expect(providerSystemPrompts).toHaveLength(2);
			expect(providerSystemPrompts[0]).toContain("keep this run override");
			expect(providerSystemPrompts[1]).toContain("keep this run override");
		} finally {
			harness.cleanup();
		}
	});

	it("stale-rejects an in-flight extension compaction after a tool is revoked", async () => {
		let capturedContext: ExtensionContext | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "active_compaction_tool",
						label: "Active Compaction Tool",
						description: "Remains active while compaction is prepared",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "active" }], details: {} }),
					});
					pi.registerTool({
						name: "mcp__revoked_server__tool",
						label: "Revoked MCP Tool",
						description: "Is revoked before its summary can apply",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "revoked" }], details: {} }),
					});
					pi.on("agent_settled", (_event, ctx) => {
						capturedContext = ctx;
					});
				},
			],
		});

		try {
			harness.session.setActiveToolsByName(["active_compaction_tool", "mcp__revoked_server__tool"]);
			harness.setResponses([fauxAssistantMessage("seed response")]);
			await harness.session.prompt("seed in-flight compaction context");
			if (!capturedContext) throw new Error("Expected an ExtensionContext from agent_settled");
			const firstEntry = (await harness.sessionManager.getEntries())[0];
			if (!firstEntry) throw new Error("Expected a persisted source entry");
			const expectedRevision = capturedContext.getMessageRevision();
			const signal = capturedContext.beginCompaction?.({ reason: "extension" });
			if (!signal) throw new Error("Expected compaction feedback signal");

			harness.session.setActiveToolsByName(["active_compaction_tool"]);
			const result = await capturedContext.applyCompaction(
				{
					summary: "summary prepared with mcp__revoked_server__tool",
					firstKeptEntryId: firstEntry.id,
					tokensBefore: 42,
				},
				{ reason: "extension", expectedRevision },
			);

			expect(result).toEqual({ applied: false, reason: "stale" });
			expect(
				(await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction"),
			).toHaveLength(0);
		} finally {
			capturedContext?.endCompaction?.({ reason: "extension" });
			harness.cleanup();
		}
	});
});
