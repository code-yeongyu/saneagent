import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

// senpi#7832: a credential refusal (401) must not walk to another model of the SAME provider: it goes through the same
// credential, so it cannot help, and its own failure would replace the actionable 401 as the turn's error.
const primary = "faux/faux-1";

function credentialRefusal(): AssistantMessage {
	return {
		...fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: '401 {"type":"authentication_error","message":"invalid x-api-key"}',
		}),
		providerDiagnostic: { category: "auth", httpStatus: 401, evidence: "structured_status" },
	};
}

describe("a credential refusal and the fallback chain (#7832)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("does not fall back to another model of the same provider, and the 401 stays the turn's error", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, fallbackChains: { [primary]: ["faux/faux-2"] } },
			},
		});
		harnesses.push(harness);
		harness.setResponses([credentialRefusal(), fauxAssistantMessage("must not be reached")]);

		await harness.session.prompt("hello");

		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.faux.state.callCount).toBe(1);
		const [end] = harness.eventsOfType("agent_end");
		const last = end?.messages.at(-1);
		expect(last?.role === "assistant" ? last.errorMessage : undefined).toContain("401");
	});
});
