import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, type Harness } from "../harness.ts";

// senpi#8002: input admitted while a run was active, whose run then ended while an `input` extension handler was
// still running, was queued onto the idle session. Nothing drains the queue of an idle session, so the message never
// ran. It now starts its own turn, after a policy-refused turn as after an answered one.
const REFUSAL = fauxAssistantMessage("", {
	stopReason: "error",
	errorMessage: "Cyber safeguards flagged this message. (invalid_request)",
});

function nextAgentStart(harness: Harness): Promise<void> {
	return new Promise((resolve) => {
		const off = harness.session.subscribe((event) => {
			if (event.type !== "agent_start") return;
			off();
			resolve();
		});
	});
}

function answered(harness: Harness, text: string): Promise<void> {
	return new Promise((resolve) => {
		const off = harness.session.subscribe((event) => {
			if (event.type !== "agent_settled" || !getAssistantTexts(harness).includes(text)) return;
			off();
			resolve();
		});
	});
}

describe("senpi#8002 input queued while its run ends", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	for (const [label, first] of [
		["a policy-refused turn", REFUSAL],
		["an answered turn", fauxAssistantMessage("first answer")],
	] as const) {
		it(`starts its own turn after ${label}`, async () => {
			let session: Harness["session"] | undefined;
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						// An input hook that outlives the turn it arrived in: the run ends before admission resumes.
						pi.on("input", async (event) => {
							if (event.text === "second") await session?.waitForIdle();
							return { action: "continue" };
						});
					},
				],
			});
			harnesses.push(harness);
			session = harness.session;
			harness.setResponses([first, fauxAssistantMessage("hello back")]);

			const started = nextAgentStart(harness);
			const firstPrompt = harness.session.prompt("first");
			await started;
			const reply = answered(harness, "hello back");
			let disposition: string | undefined;
			const secondPrompt = harness.session.prompt("second", {
				streamingBehavior: "followUp",
				promptDisposition: (next) => {
					disposition = next;
				},
			});
			await firstPrompt;
			await secondPrompt;
			await reply;

			expect({
				disposition,
				requests: harness.faux.getCallLog().length,
				last: getAssistantTexts(harness).at(-1),
				queued: harness.session.pendingMessageCount,
				streaming: harness.session.isStreaming,
			}).toEqual({ disposition: "queued", requests: 2, last: "hello back", queued: 0, streaming: false });
		});
	}
});
