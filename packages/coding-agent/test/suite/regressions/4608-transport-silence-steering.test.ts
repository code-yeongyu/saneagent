import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getMessageText, getUserTexts, type Harness } from "../harness.ts";

const TRANSPORT_SILENT =
	"Provider transport went silent and timed out after 60000ms (raise transportSilenceTimeoutMs: retry.provider.transportSilenceTimeoutMs in senpi settings; 0 disables)";

function getRequestUserTexts(harness: Harness): string[][] {
	return harness.faux
		.getCallLog()
		.map((call) =>
			call.context.messages.filter((message) => message.role === "user").map((message) => getMessageText(message)),
		);
}

describe("transport-silence stall (senpi#4608)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.useRealTimers();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("shows the provider wait, and steering queued while the attempt was silent survives the stall retry", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 } } });
		harnesses.push(harness);
		const attemptStarted = Promise.withResolvers<void>();
		const attemptEnds = Promise.withResolvers<void>();
		const silentAttempt: FauxResponseFactory = async () => {
			attemptStarted.resolve();
			await attemptEnds.promise;
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: TRANSPORT_SILENT });
		};
		harness.setResponses([
			silentAttempt,
			fauxAssistantMessage("original request recovered"),
			fauxAssistantMessage("steering request recovered"),
		]);
		const waits: Array<number | undefined> = [];
		const steeringAnswered = Promise.withResolvers<void>();
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "provider_wait") waits.push(event.silentSince);
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				getMessageText(event.message) === "steering request recovered"
			) {
				steeringAnswered.resolve();
			}
		});

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		let silentFrom = 0;
		let steering: Promise<unknown> | undefined;
		try {
			const prompting = harness.session.prompt("original request");
			await attemptStarted.promise;
			silentFrom = Date.now();
			await vi.advanceTimersByTimeAsync(15_000);
			expect(waits).toEqual([silentFrom]);
			steering = harness.session.steer("continue");
			vi.useRealTimers();
			attemptEnds.resolve();
			await prompting;
			await steering;
			await steeringAnswered.promise;
		} finally {
			vi.useRealTimers();
			attemptEnds.resolve();
			unsubscribe();
		}

		expect(waits).toEqual([silentFrom, undefined]);
		expect(getRequestUserTexts(harness)).toEqual([
			["original request"],
			["original request"],
			["original request", "continue"],
		]);
		expect(getUserTexts(harness)).toEqual(["original request", "continue"]);
	});
});
