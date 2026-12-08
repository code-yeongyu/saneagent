import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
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

	for (const streamingBehavior of ["followUp", undefined] as const) {
		it(`answers the next message after a refused turn with every builtin extension loaded (${streamingBehavior ?? "plain prompt"})`, async () => {
			const harness = await createHarness({
				persistSession: true,
				extensionFactories: builtinExtensions.map((extension) => extension.factory),
			});
			harnesses.push(harness);
			harness.setResponses([REFUSAL, fauxAssistantMessage("hello back")]);

			await harness.session.prompt("flagged");
			const idleAfterRefusal = { streaming: harness.session.isStreaming, idle: harness.session.isIdle };
			const reply = answered(harness, "hello back");
			await harness.session.prompt("hello", streamingBehavior === undefined ? {} : { streamingBehavior });
			await reply;

			expect({
				idleAfterRefusal,
				requests: harness.faux.getCallLog().length,
				last: getAssistantTexts(harness).at(-1),
				queued: harness.session.pendingMessageCount,
			}).toEqual({ idleAfterRefusal: { streaming: false, idle: true }, requests: 2, last: "hello back", queued: 0 });
		});
	}

	it("runs two inputs queued as their run ends in one run, in arrival order", async () => {
		let session: Harness["session"] | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (event.text !== "first") await session?.waitForIdle();
						return { action: "continue" };
					});
				},
			],
		});
		harnesses.push(harness);
		session = harness.session;
		harness.setResponses([REFUSAL, fauxAssistantMessage("answer two"), fauxAssistantMessage("answer three")]);

		const started = nextAgentStart(harness);
		const firstPrompt = harness.session.prompt("first");
		await started;
		let runs = 0;
		harness.session.subscribe((event) => {
			if (event.type === "agent_start") runs++;
		});
		const reply = answered(harness, "answer three");
		const second = harness.session.prompt("second", { streamingBehavior: "followUp" });
		const third = harness.session.prompt("third", { streamingBehavior: "followUp" });
		await Promise.all([firstPrompt, second, third]);
		await reply;

		expect({
			runs,
			answers: getAssistantTexts(harness),
			lastRequest: harness.faux
				.getCallLog()
				.at(-1)
				?.context.messages.flatMap((message) =>
					message.role === "user"
						? [
								typeof message.content === "string"
									? message.content
									: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
							]
						: [],
				),
			queued: harness.session.pendingMessageCount,
			streaming: harness.session.isStreaming,
		}).toEqual({
			runs: 1,
			answers: ["answer two", "answer three"],
			lastRequest: ["second", "third"],
			queued: 0,
			streaming: false,
		});
	});
});
