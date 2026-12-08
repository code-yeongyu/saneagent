import { afterEach, describe, expect, it } from "vitest";
import { ModelUsabilityBudgetError } from "../../../src/core/extensions/builtin/compaction/model-usability-budget.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#8411: compaction keeps the session's first user message verbatim (#8305), so no compaction can shrink the
// context below it. A switch to a model whose window cannot hold that message must be refused when it is asked for,
// not predicted to fit after a compaction that then cannot deliver.

function appendTurn(harness: Harness, prompt: string, reply: string, timestamp: number): void {
	const model = harness.getModel();
	harness.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: prompt }], timestamp });
	harness.sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: reply }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: timestamp + 1,
	});
}

async function seedOversizedBrief(harness: Harness): Promise<void> {
	const timestamp = Date.now();
	appendTurn(harness, "oversized session brief ".repeat(40_000), "earlier response", timestamp - 4);
	appendTurn(harness, "continue", "still working", timestamp - 2);
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
}

describe("senpi#8411: the model-switch prediction counts the first message compaction keeps", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("refuses up front, with the kept first message as the reason, and runs no compaction", async () => {
		// Given: a session whose first message alone is larger than the target window can hold.
		const harness = await createHarness({
			models: [
				{ id: "million", contextWindow: 1_000_000, maxTokens: 32_000 },
				{ id: "272k", contextWindow: 272_000, maxTokens: 32_000 },
			],
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(harness);
		await seedOversizedBrief(harness);
		const target = harness.getModel("272k");
		if (!target) throw new Error("missing 272k target fixture");

		// When
		const refusal = await harness.session.setModel(target).then(
			() => undefined,
			(error: unknown) => error,
		);

		// Then: the switch is refused now, not held for a compaction that cannot make it fit.
		expect(refusal).toBeInstanceOf(ModelUsabilityBudgetError);
		if (!(refusal instanceof ModelUsabilityBudgetError)) return;
		expect(refusal.projection.verdict).toBe("impossible");
		expect(refusal.projection.keptFirstMessageOutgrowsWindow).toBe(true);
		const fixedTokens = refusal.projection.requiredTokens - refusal.projection.liveContextTokens;
		expect(refusal.projection.keptFirstMessageTokens + fixedTokens).toBeGreaterThan(target.contextWindow);
		expect(refusal.projection.postCompactionRequiredTokens).toBeLessThanOrEqual(target.contextWindow);
		expect(refusal.message).toContain("first user message");
		expect(harness.session.pendingModelSwitch).toBeUndefined();
		expect(harness.eventsOfType("model_change_pending")).toHaveLength(0);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
		expect(harness.session.model?.id).toBe("million");
		expect(harness.eventsOfType("model_change_rejected")).toHaveLength(1);
	});
});
