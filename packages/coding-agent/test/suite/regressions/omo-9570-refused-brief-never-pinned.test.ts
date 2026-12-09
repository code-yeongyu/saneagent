import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// oh-my-openagent#9570 x senpi#7989: the pinned brief is the first user message the session projection still
// carries. A first prompt a policy refusal ended is out of context for good, so no compaction may pin it back in:
// not the first one, not a later one carrying the pin forward, and not after the session is reopened.
const REFUSED = "flagged request";

const summarizeInExtension: ExtensionFactory = (pi) => {
	pi.on("session_before_compact", (event) => ({
		compaction: {
			summary: `summary of ${event.reason}`,
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			tokensBefore: event.preparation.tokensBefore,
		},
	}));
};

function userTexts(messages: readonly { role: string }[]): string[] {
	return messages.flatMap((message) => (message.role === "user" ? [getMessageText(message)] : []));
}

function requestUserTexts(harness: Harness): string[][] {
	return harness.faux.getCallLog().map((call) => userTexts(call.context.messages));
}

describe("oh-my-openagent#9570: a refused first prompt is never pinned", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("keeps the refused first prompt out of every request across repeated compaction and reopen", async () => {
		// Given: a first prompt a typed policy refusal ended, then a successful turn.
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [summarizeInExtension],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "The model refused",
				stopDetails: { type: "refusal" },
			}),
			fauxAssistantMessage("hello back"),
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
		]);
		await harness.session.prompt(REFUSED);
		await harness.session.prompt("hello");

		// When: the session compacts, works, compacts again, and works again.
		await harness.session.compact();
		await harness.session.prompt("after the first compaction");
		await harness.session.compact();
		await harness.session.prompt("after the second compaction");

		// Then: only the refused request itself ever carried the refused prompt; the live projection does not.
		const requests = requestUserTexts(harness);
		expect(requests[0]).toEqual([REFUSED]);
		expect(requests.slice(1).flat()).not.toContain(REFUSED);
		expect(userTexts((await harness.sessionManager.buildSessionContext()).messages)).not.toContain(REFUSED);

		// And: the reopened session's projection, and its next request, still leave it out.
		const file = harness.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a session file");
		const reopened = SessionManager.open(file);
		expect(userTexts((await reopened.buildSessionContext()).messages)).not.toContain(REFUSED);
		const resumed = await createHarness({
			sessionManager: reopened,
			restoreSessionContext: true,
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [summarizeInExtension],
		});
		harnesses.push(resumed);
		resumed.setResponses([fauxAssistantMessage("third answer"), fauxAssistantMessage("fourth answer")]);
		await resumed.session.compact();
		await resumed.session.prompt("after the reopened compaction");
		expect(requestUserTexts(resumed).flat()).not.toContain(REFUSED);
	});
});
