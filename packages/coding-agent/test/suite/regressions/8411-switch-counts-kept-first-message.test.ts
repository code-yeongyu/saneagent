import { afterEach, describe, expect, it } from "vitest";
import { ModelUsabilityBudgetError } from "../../../src/core/extensions/builtin/compaction/model-usability-budget.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#8411: compaction keeps the session's first user message verbatim (#8305), so no compaction can shrink the
// context below it. A switch to a model whose window cannot hold that message must be refused when it is asked for,
// not predicted to fit after a compaction that then cannot deliver.

function appendTurn(harness: Harness, prompt: string, reply: string, timestamp: number, reportedInput = 0): string {
	const model = harness.getModel();
	const userId = harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: prompt }],
		timestamp,
	});
	harness.sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: reply }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: reportedInput,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: reportedInput,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: timestamp + 1,
	});
	return userId;
}

const OVERSIZED_BRIEF = "oversized session brief ".repeat(40_000);

async function seedOversizedBrief(harness: Harness, reportedInput = 0): Promise<void> {
	const timestamp = Date.now();
	appendTurn(harness, OVERSIZED_BRIEF, "earlier response", timestamp - 4, reportedInput);
	appendTurn(harness, "continue", "still working", timestamp - 2, reportedInput);
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
}

// The brief after a compaction kept a window that starts past it: the compaction entry pins it (#8305).
async function seedPinnedOversizedBrief(harness: Harness, reportedInput: number): Promise<void> {
	const timestamp = Date.now();
	appendTurn(harness, OVERSIZED_BRIEF, "earlier response", timestamp - 6, reportedInput);
	const keptId = appendTurn(harness, "continue", "still working", timestamp - 4, reportedInput);
	harness.sessionManager.appendCompaction("earlier work summary", keptId, reportedInput);
	appendTurn(harness, "next step", "done", timestamp - 2, reportedInput);
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
}

async function createSwitchHarness(harnesses: Harness[]): Promise<Harness> {
	const harness = await createHarness({
		models: [
			{ id: "million", contextWindow: 1_000_000, maxTokens: 32_000 },
			{ id: "272k", contextWindow: 272_000, maxTokens: 32_000 },
		],
		settings: { compaction: { keepRecentTokens: 1 } },
	});
	harnesses.push(harness);
	return harness;
}

// Returns the refused projection's live context so each case can say what usage it was charged.
async function expectKeptBriefRefusal(harness: Harness): Promise<number> {
	const target = harness.getModel("272k");
	if (!target) throw new Error("missing 272k target fixture");
	const refusal = await harness.session.setModel(target).then(
		() => undefined,
		(error: unknown) => error,
	);
	expect(refusal).toBeInstanceOf(ModelUsabilityBudgetError);
	if (!(refusal instanceof ModelUsabilityBudgetError)) throw new Error("switch was not refused");
	const fixedTokens = refusal.projection.requiredTokens - refusal.projection.keptFirstMessageTokens;
	expect(refusal.projection.liveContextTokens + fixedTokens).toBeLessThanOrEqual(target.contextWindow);
	expect(refusal.projection.verdict).toBe("impossible");
	expect(refusal.projection.usable).toBe(false);
	expect(refusal.projection.keptFirstMessageOutgrowsWindow).toBe(true);
	expect(refusal.projection.requiredTokens).toBeGreaterThan(target.contextWindow);
	expect(refusal.projection.shortfallTokens).toBe(refusal.projection.requiredTokens - target.contextWindow);
	expect(harness.session.pendingModelSwitch).toBeUndefined();
	expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	expect(harness.session.model?.id).toBe("million");
	return refusal.projection.liveContextTokens;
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

	it("refuses even when positive reported usage makes the live context look small enough to fit", async () => {
		// Given: the oversized brief, with providers reporting a live context the 272k window could hold on its own.
		const harness = await createSwitchHarness(harnesses);
		await seedOversizedBrief(harness, 200_000);

		// When / Then: the kept brief is a floor on the requirement, so `fits-now` cannot win.
		expect(await expectKeptBriefRefusal(harness)).toBeGreaterThan(0);
	});

	it("refuses when the reported usage is at or below the fixed prefix, so the downswitch charges 0 live tokens", async () => {
		// Given: the oversized brief with a positive usage report the fixed prefix absorbs entirely.
		const harness = await createSwitchHarness(harnesses);
		await seedOversizedBrief(harness, 1);

		// When / Then: a downswitch at zero charged live tokens still carries the kept brief.
		expect(await expectKeptBriefRefusal(harness)).toBe(0);
	});

	it("refuses the same way once a compaction pins the brief", async () => {
		// Given: a compaction whose kept window starts after the brief, so the compaction entry now holds it.
		const harness = await createSwitchHarness(harnesses);
		await seedPinnedOversizedBrief(harness, 200_000);
		const compaction = (await harness.sessionManager.getEntries()).find((entry) => entry.type === "compaction");
		expect(compaction?.type === "compaction" ? compaction.firstUserMessage : undefined).toBeDefined();

		// When / Then
		expect(await expectKeptBriefRefusal(harness)).toBeGreaterThan(0);
	});

	it("refuses a pinned brief when the reported usage charges the downswitch 0 live tokens", async () => {
		// Given: the pinned brief with a usage report the fixed prefix absorbs.
		const harness = await createSwitchHarness(harnesses);
		await seedPinnedOversizedBrief(harness, 1);

		// When / Then
		expect(await expectKeptBriefRefusal(harness)).toBe(0);
	});
});
