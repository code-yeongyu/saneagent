import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// senpi#7989: the policy wording is matched only in provider stop/error fields. A reply or a tool result that quotes
// it is ordinary content: it stays in context, is no refusal, and moves no model.
const USAGE_POLICY =
	"This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.";
const QUOTED_NOTICE = "The log line reads: Cyber safeguards flagged this message.";

const policyPageTool: AgentTool = {
	name: "read_policy",
	label: "Read policy",
	description: "Read the policy page",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: USAGE_POLICY }], details: {} }),
};

describe("senpi#7989 policy wording is read from provider fields only", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("keeps a reply quoting the safeguards notice and a tool result carrying the Usage Policy text", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			tools: [policyPageTool],
			settings: {
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, fallbackChains: { "faux/faux-1": ["faux/faux-2"] } },
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("read_policy", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(QUOTED_NOTICE),
			fauxAssistantMessage("next answer"),
		]);

		await harness.session.prompt("what does the policy page say?");
		await harness.session.prompt("thanks");

		const lastRequest = harness.faux.getCallLog().at(-1);
		expect({
			models: harness.faux.getCallLog().map((call) => call.modelId),
			lastRequest: lastRequest?.context.messages.map((message) => `${message.role}:${getMessageText(message)}`),
			applied: harness.eventsOfType("retry_fallback_applied"),
			failures: harness.eventsOfType("agent_end").map((event) => event.failure),
			contextEdits: (await harness.sessionManager.getEntries()).filter((entry) => entry.type === "context_edit"),
		}).toEqual({
			models: ["faux-1", "faux-1", "faux-1"],
			lastRequest: [
				"user:what does the policy page say?",
				"assistant:",
				`toolResult:${USAGE_POLICY}`,
				`assistant:${QUOTED_NOTICE}`,
				"user:thanks",
			],
			applied: [],
			failures: [undefined, undefined],
			contextEdits: [],
		});
	});
});
