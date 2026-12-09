import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness, getUserTexts, type Harness } from "../harness.ts";

/**
 * senpi#3159: without trusted provider usage, admission projected only the transcript. The request also
 * carries the system prompt and tool schemas, so a tiny transcript under a large prefix overflowed the
 * window at the provider instead of being held locally. Trusted usage already measured that prefix.
 */

const WINDOW = { id: "faux-1", contextWindow: 10_000, maxTokens: 1_000 };
const SETTINGS = { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1_000 } };

/** One registered tool whose schema alone is about 12k estimated tokens (4 chars per token). */
const largeToolSchema: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "large_schema_tool",
		label: "Large schema tool",
		description: "d".repeat(48_000),
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
	});
};

function usage(totalTokens: number) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

async function seedAnsweredTurn(harness: Harness, usageTokens: number): Promise<string> {
	const now = Date.now();
	const model = harness.getModel();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "earlier prompt" }],
		timestamp: now - 3000,
	});
	const assistantId = harness.sessionManager.appendMessage({
		...fauxAssistantMessage("earlier response", { timestamp: now - 2000 }),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage(usageTokens),
	});
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
	return assistantId;
}

describe("projection-only admission counts the request prefix (senpi#3159)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("holds a new session's prompt locally when the tool schemas alone exceed the window", async () => {
		const harness = await createHarness({
			models: [WINDOW],
			settings: SETTINGS,
			extensionFactories: [largeToolSchema],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("must not reach provider")]);

		await expect(harness.session.prompt("hi")).rejects.toThrow();
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("compacts before the prompt when a context edit invalidated usage and the prefix overflows the window", async () => {
		const harness = await createHarness({
			models: [WINDOW],
			settings: SETTINGS,
			extensionFactories: [largeToolSchema],
		});
		harnesses.push(harness);
		const assistantId = await seedAnsweredTurn(harness, 2_000);
		harness.sessionManager.appendContextEdit(assistantId, {
			content: [{ type: "text", text: "edited response" }],
		});
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		harness.setResponses([fauxAssistantMessage("summary"), fauxAssistantMessage("answered")]);

		await harness.session.prompt("next prompt");
		expect(harness.eventsOfType("compaction_start")).toContainEqual(
			expect.objectContaining({ reason: "pre_prompt" }),
		);
	});

	it("does not add the prefix again to trusted provider usage", async () => {
		const harness = await createHarness({
			models: [WINDOW],
			settings: SETTINGS,
			extensionFactories: [largeToolSchema],
		});
		harnesses.push(harness);
		// The provider measured 2,000 tokens for the whole request, prefix included.
		await seedAnsweredTurn(harness, 2_000);
		harness.setResponses([fauxAssistantMessage("answered")]);

		await expect(harness.session.prompt("next prompt")).resolves.toBeUndefined();
		expect(getUserTexts(harness)).toContain("next prompt");
	});
});
