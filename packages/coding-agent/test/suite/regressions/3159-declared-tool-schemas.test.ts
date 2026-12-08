import { fauxAssistantMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness, type Harness } from "../harness.ts";

/**
 * senpi#3159: projection-only admission counts the request prefix. On a model that accepts an allowed-tools
 * restriction (senpi#2095) the request also declares every tool the session has activated, inactive ones
 * included, so their schemas belong in the estimate. Any other route sends only the active tools.
 */

const WINDOW = { id: "faux-1", contextWindow: 10_000, maxTokens: 1_000 };
const SETTINGS = { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1_000 } };
const LARGE_TOOL = "large_schema_tool";

/** One registered tool whose schema alone is about 12k estimated tokens (4 chars per token). */
const largeToolSchema: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: LARGE_TOOL,
		label: "Large schema tool",
		description: "d".repeat(48_000),
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
	});
};

async function createSessionWithInactiveLargeTool(route: { supportsAllowedTools: boolean; baseUrl: string }) {
	const harness = await createHarness({
		models: [WINDOW],
		settings: SETTINGS,
		extensionFactories: [largeToolSchema],
	});
	Object.assign(harness.agent.state.model, {
		baseUrl: route.baseUrl,
		compat: { supportsAllowedTools: route.supportsAllowedTools },
	});
	const activeWithoutLarge = harness.session.getActiveToolNames().filter((name) => name !== LARGE_TOOL);
	harness.session.setActiveToolsByName([...activeWithoutLarge, LARGE_TOOL]);
	harness.session.setActiveToolsByName(activeWithoutLarge);
	return harness;
}

describe("projection-only admission counts declared tool schemas the request sends (senpi#3159)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("holds the prompt locally when an inactive declared schema overflows the window on an allowed-tools route", async () => {
		const harness = await createSessionWithInactiveLargeTool({
			supportsAllowedTools: true,
			baseUrl: "https://api.openai.com/v1",
		});
		harnesses.push(harness);
		expect(harness.session.getActiveToolNames()).not.toContain(LARGE_TOOL);
		expect(harness.agent.state.declaredTools?.map((tool) => tool.name)).toContain(LARGE_TOOL);
		harness.setResponses([fauxAssistantMessage("must not reach provider")]);

		await expect(harness.session.prompt("hi")).rejects.toThrow();
		expect(harness.faux.state.callCount).toBe(0);
	});

	it.each([
		["a model without the allowed-tools flag", { supportsAllowedTools: false, baseUrl: "https://api.openai.com/v1" }],
		["a flagged model behind a gateway", { supportsAllowedTools: true, baseUrl: "https://gateway.example.com/v1" }],
	])("admits the prompt on %s, whose request omits the inactive schema", async (_label, route) => {
		const harness = await createSessionWithInactiveLargeTool(route);
		harnesses.push(harness);
		const sentTools: string[][] = [];
		harness.setResponses([
			(context: TranscriptContext) => {
				sentTools.push(getCurrentTools(context.messages).map((tool) => tool.name));
				return fauxAssistantMessage("answered");
			},
		]);

		await expect(harness.session.prompt("hi")).resolves.toBeUndefined();
		expect(harness.faux.state.callCount).toBe(1);
		expect(sentTools[0]).not.toContain(LARGE_TOOL);
	});
});
