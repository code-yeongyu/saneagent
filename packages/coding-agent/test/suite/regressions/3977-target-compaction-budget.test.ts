import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	ModelUsabilityBudgetError,
	projectModelUsabilityBudget,
} from "../../../src/core/extensions/builtin/compaction/model-usability-budget.ts";
import { createHarness, type Harness } from "../harness.ts";

function requireModel(harness: Harness, id: string) {
	const model = harness.getModel(id);
	if (!model) throw new Error(`the faux harness has no model "${id}"`);
	return model;
}

describe("#3977 / #3636 target-owned compaction budget", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	async function setupReverseReserve() {
		const harness = await createHarness({
			models: [
				{ id: "source", contextWindow: 1_000_000, maxTokens: 8_192 },
				{ id: "target", contextWindow: 128_000, maxTokens: 8_192 },
			],
			tools: [],
			settings: {
				compaction: {
					enabled: true,
					reserveScalingEnabled: false,
					speculativeEnabled: false,
					modelOverrides: {
						"faux/source": { reserveTokens: 16_384 },
						"faux/target": { reserveTokens: 120_000 },
					},
				},
			},
		});
		harnesses.push(harness);
		harness.agent.state.systemPrompt = "x";
		const target = harness.getModel("target");
		if (!target) throw new Error("missing target model fixture");
		return { session: harness.session, target };
	}

	it("refuses a target whose larger reserve exceeds its window by the exact shortfall", async () => {
		const { session, target } = await setupReverseReserve();

		let refusal: ModelUsabilityBudgetError | undefined;
		try {
			session.assertModelUsable(target, 0, { admission: "switch", includeSpeculationLead: false });
		} catch (error) {
			if (!(error instanceof ModelUsabilityBudgetError)) throw error;
			refusal = error;
		}
		// One prompt token + 8,192 output + 120,000 target reserve + 8,192 safety - 128,000 window.
		expect(refusal?.projection).toMatchObject({
			model: "faux/target",
			compactionReserveTokens: 120_000,
			shortfallTokens: 8_385,
		});
		expect(session.model?.id).toBe("source");
	});

	for (const contextWindow of [128_000, 400_000]) {
		it.each(["default", "ordinary", "override"] as const)(
			`admits an empty session to ${contextWindow} with the target's %s reserve`,
			async (setting) => {
				const harness = await createHarness({
					provider: "faux",
					models: [
						{ id: "million", contextWindow: 1_000_000, maxTokens: 8_192 },
						{ id: "target", contextWindow, maxTokens: 8_192 },
					],
					tools: [],
					settings: {
						compaction: {
							...(setting === "ordinary" ? { reserveTokens: 24_000 } : {}),
							modelOverrides: {
								"faux/million": { reserveTokens: 750_000, keepRecentTokens: 120_000 },
								...(setting === "override"
									? { "faux/target": { reserveTokens: 28_000, keepRecentTokens: 1_024 } }
									: {}),
							},
						},
					},
				});
				harnesses.push(harness);
				const target = requireModel(harness, "target");
				expect(harness.session.model?.id).toBe("million");
				await harness.session.setModel(target);
				expect(harness.session.model?.id).toBe("target");
				expect(harness.session.pendingModelSwitch).toBeUndefined();
				expect(harness.eventsOfType("model_change_rejected")).toHaveLength(0);
			},
		);

		it(`rejects real ${contextWindow} overflow using only target overhead`, async () => {
			const harness = await createHarness({
				provider: "faux",
				models: [
					{ id: "million", contextWindow: 1_000_000, maxTokens: 8_192 },
					{ id: "target", contextWindow, maxTokens: 8_192 },
				],
				tools: [],
				settings: {
					compaction: {
						modelOverrides: {
							"faux/million": { reserveTokens: 672_000 },
							"faux/target": { reserveTokens: 20_000 },
						},
					},
				},
			});
			harnesses.push(harness);
			const target = requireModel(harness, "target");
			const expected = projectModelUsabilityBudget({
				model: target,
				systemPrompt: harness.agent.state.systemPrompt,
				tools: harness.agent.state.tools,
				compaction: harness.settingsManager.getCompactionSettings(target),
				liveContextTokens: contextWindow,
				admission: "switch",
				includeSpeculationLead: false,
			});
			let error: unknown;
			try {
				harness.session.assertModelUsable(target, contextWindow, {
					admission: "switch",
					includeSpeculationLead: false,
				});
			} catch (reason) {
				error = reason;
			}
			expect(error).toBeInstanceOf(ModelUsabilityBudgetError);
			if (!(error instanceof ModelUsabilityBudgetError)) throw new Error("expected overflow rejection");
			expect(error.projection).toEqual(expected);
			expect(error.projection.compactionReserveTokens).toBe(20_000);
			expect(error.projection.shortfallTokens).toBe(expected.requiredTokens - contextWindow);
			expect(harness.session.model?.id).toBe("million");
		});

		it(`admits a tiny live session to ${contextWindow} without source overrides`, async () => {
			const harness = await createHarness({
				provider: "faux",
				models: [
					{ id: "million", contextWindow: 1_000_000, maxTokens: 8_192 },
					{ id: "target", contextWindow, maxTokens: 8_192 },
				],
				tools: [],
				settings: { compaction: { modelOverrides: { "faux/million": { reserveTokens: 672_000 } } } },
			});
			harnesses.push(harness);
			harness.sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			const assistant = fauxAssistantMessage("hello");
			harness.sessionManager.appendMessage({
				...assistant,
				provider: "faux",
				model: "million",
				usage: { ...assistant.usage, input: 100, totalTokens: 100 },
			});
			harness.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
			await harness.session.setModel(requireModel(harness, "target"));
			expect(harness.session.model?.id).toBe("target");
			expect(harness.session.pendingModelSwitch).toBeUndefined();
		});
	}
});
