import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { BLOCKED_BY_HISTORY_HOLD_KEY } from "../../../src/core/policy-refusal-streak.ts";
import { createHarness, getAssistantTexts, type Harness } from "../harness.ts";

// senpi#8003: two policy refusals in a row on one model, for different inputs, mean the history is what is refused.
const REFUSAL = fauxAssistantMessage("", {
	stopReason: "error",
	errorMessage: "Cyber safeguards flagged this message. (invalid_request)",
});

const heldByHistory = (harness: Harness) =>
	harness.session.holds.some((hold) => hold.key === BLOCKED_BY_HISTORY_HOLD_KEY);

describe("senpi#8003 blocked by history", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function refusedTwice(): Promise<Harness> {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL, fauxAssistantMessage("answered")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		return harness;
	}

	it("one refusal is the input's; a second for a different input holds the session on its history", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL]);
		await harness.session.prompt("first");
		expect({ blocked: harness.session.blockedByHistory, held: heldByHistory(harness) }).toEqual({
			blocked: undefined,
			held: false,
		});
		await harness.session.prompt("second");
		expect({ refusals: harness.session.blockedByHistory?.refusals, held: heldByHistory(harness) }).toEqual({
			refusals: 2,
			held: true,
		});
	});

	it("the same input refused again is not counted twice", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL]);
		await harness.session.prompt("same");
		await harness.session.prompt("same");
		expect(harness.session.blockedByHistory).toBeUndefined();
	});

	it("an answered turn clears the state and lifts the hold", async () => {
		const harness = await refusedTwice();
		await harness.session.prompt("third");
		expect({
			last: getAssistantTexts(harness).at(-1),
			blocked: harness.session.blockedByHistory,
			held: heldByHistory(harness),
		}).toEqual({ last: "answered", blocked: undefined, held: false });
	});

	it("a person's input still runs while the history hold is up", async () => {
		const harness = await refusedTwice();
		await harness.session.prompt("third");
		expect(harness.faux.getCallLog().length).toBe(3);
	});

	it("a model switch clears the state and lifts the hold", async () => {
		const harness = await createHarness({
			persistSession: true,
			models: [{ id: "first-model" }, { id: "second-model" }],
		});
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		expect(heldByHistory(harness)).toBe(true);
		const next = harness.getModel("second-model");
		if (next === undefined) throw new Error("second-model missing");
		await harness.session.setModel(next);
		expect({ blocked: harness.session.blockedByHistory, held: heldByHistory(harness) }).toEqual({
			blocked: undefined,
			held: false,
		});
	});
});
