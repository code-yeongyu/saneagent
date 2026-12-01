import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { FallbackRevertPolicy } from "../../../src/core/retry-fallback/settings.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// senpi#7989: a policy refusal never falls back, and its exchange leaves the model context of later turns;
// every outage fallback ends with its turn unless a staying revert policy is opted into.
const primary = "faux/faux-1";
const fallback = "other-faux/faux-2";

const POLICY_REFUSALS = [
	["a typed refusal stop", { errorMessage: "The model refused", stopDetails: { type: "refusal" as const } }],
	["an untyped safeguards error", { errorMessage: "Cyber safeguards flagged this message. (invalid_request)" }],
] as const;

function failure(errorMessage: string) {
	return fauxAssistantMessage("", { stopReason: "error", errorMessage });
}

// A refusal used to fall back only while the same-model retry budget allowed one more attempt.
async function harnessWithChain(revertPolicy?: FallbackRevertPolicy, maxRetries = 0): Promise<Harness> {
	const harness = await createHarness({
		models: [{ id: "faux-1" }, { id: "faux-2" }],
		fallbackNow: () => 0,
		settings: {
			retry: {
				enabled: true,
				maxRetries,
				baseDelayMs: 1,
				fallbackChains: { [primary]: [fallback] },
				...(revertPolicy === undefined ? {} : { fallbackRevertPolicy: revertPolicy }),
			},
		},
	});
	registerFallbackModels(harness, "other-faux", ["faux-2"]);
	return harness;
}

function requests(harness: Harness): { model: string; texts: string[] }[] {
	return harness.faux.getCallLog().map((call) => ({
		model: call.modelId,
		texts: call.context.messages.filter((message) => message.role === "user").map(getMessageText),
	}));
}

describe("senpi#7989 policy refusals and turn-scoped fallback", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	for (const [label, refusal] of POLICY_REFUSALS) {
		it(`ends the turn on ${label} without a fallback and leaves the refused exchange out of later requests`, async () => {
			const harness = await harnessWithChain(undefined, 3);
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", ...refusal }),
				fauxAssistantMessage("harmless answer"),
			]);

			await harness.session.prompt("flagged request");
			await harness.session.prompt("harmless follow-up");

			const entries = await harness.sessionManager.getEntries();
			// Resume and compaction both start from the session projection.
			const projection = await harness.sessionManager.buildSessionProjection();
			expect({
				requests: requests(harness),
				applied: harness.eventsOfType("retry_fallback_applied"),
				retries: harness.eventsOfType("auto_retry_start"),
				modelChanges: entries.filter((entry) => entry.type === "model_change"),
				failure: harness.eventsOfType("agent_end")[0]?.failure?.category,
				projected: projection.messages.flatMap((message) =>
					message.role === "user" ? [getMessageText(message)] : [],
				),
				transcript: entries.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "user" ? [getMessageText(entry.message)] : [],
				),
			}).toEqual({
				requests: [
					{ model: "faux-1", texts: ["flagged request"] },
					{ model: "faux-1", texts: ["harmless follow-up"] },
				],
				applied: [],
				retries: [],
				modelChanges: [],
				failure: "policy_refusal",
				projected: ["harmless follow-up"],
				transcript: ["flagged request", "harmless follow-up"],
			});
		});
	}

	it("keeps a transient fallback for its turn only, then starts the next turn on the chosen model", async () => {
		const harness = await harnessWithChain();
		harnesses.push(harness);
		harness.setResponses([
			failure("overloaded_error"),
			fauxAssistantMessage("fallback answer"),
			fauxAssistantMessage("primary answer"),
		]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");

		expect({
			models: requests(harness).map((request) => request.model),
			applied: harness.eventsOfType("retry_fallback_applied").map(({ reason, scope }) => ({ reason, scope })),
			reverted: harness.eventsOfType("retry_fallback_reverted").map(({ from, to }) => [from, to]),
		}).toEqual({
			models: ["faux-1", "faux-2", "faux-1"],
			applied: [{ reason: "transient", scope: "turn" }],
			reverted: [[fallback, primary]],
		});
	});

	const BILLING = "400 invalid_request_error: Your credit balance is too low to access the API.";
	const POOL_BLOCKED =
		"All Claude accounts for anthropic-subscription are currently blocked (rate limit or auth errors).";
	for (const [label, errorMessage] of [
		["a billing failure", BILLING],
		["an account-pool refusal", POOL_BLOCKED],
	] as const) {
		it(`ends ${label} fallback with its turn by default`, async () => {
			const harness = await harnessWithChain();
			harnesses.push(harness);
			harness.setResponses([
				failure(errorMessage),
				fauxAssistantMessage("fallback"),
				fauxAssistantMessage("primary"),
			]);

			await harness.session.prompt("first");
			await harness.session.prompt("second");

			expect(requests(harness).map((request) => request.model)).toEqual(["faux-1", "faux-2", "faux-1"]);
			expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ scope: "turn" }]);
		});
	}

	it('keeps a billing fallback across turns when fallbackRevertPolicy opts into "cooldown-expiry"', async () => {
		const harness = await harnessWithChain("cooldown-expiry");
		harnesses.push(harness);
		harness.setResponses([
			failure(BILLING),
			fauxAssistantMessage("fallback"),
			fauxAssistantMessage("still fallback"),
		]);

		await harness.session.prompt("first");
		await harness.session.prompt("second");

		expect(requests(harness).map((request) => request.model)).toEqual(["faux-1", "faux-2", "faux-2"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ reason: "billing", scope: "session" }]);
		expect(harness.eventsOfType("retry_fallback_reverted")).toEqual([]);
	});
});
