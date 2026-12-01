import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, registerFauxProvider } from "../../src/providers/faux.ts";
import { complete } from "../../src/stream.ts";
import type { Context } from "../../src/types.ts";

function userMessage(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

describe("complete() with tool-call-middleware", () => {
	it("works without tools (no transformation needed)", async () => {
		// given
		const faux = registerFauxProvider({
			tokensPerSecond: 1000,
		});

		const responseText = "Hello! How can I help you today?";
		faux.setResponses([fauxAssistantMessage([fauxText(responseText)], { stopReason: "stop" })]);

		const model = faux.getModel();
		const context: Context = {
			messages: [userMessage("Hi there!")],
			// No tools
		};

		// when - complete without middleware wrapping
		const result = await complete(model, context);

		// then
		expect(result.role).toBe("assistant");
		expect(result.content).toHaveLength(1);
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: responseText,
		});
		expect(result.stopReason).toBe("stop");

		faux.unregister();
	});
});
