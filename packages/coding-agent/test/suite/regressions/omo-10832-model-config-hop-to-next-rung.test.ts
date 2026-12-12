import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

// omo#10832: a gateway that still routes a model but has no account with capacity for it answers
// `400 unknown provider for model ...`, a model configuration error. With `retry.modelConfigFallback` on, the turn
// continues on the next designated rung that is another model, with the same transcript, so a tool that already ran
// is never run again. Off (the default), the turn ends as senpi#4282 requires.

const primary = "faux/faux-1";
const unknownProvider = '400 {"error":{"message":"unknown provider for model faux-1","type":"invalid_request_error"}}';

function countingTool(runs: string[]): AgentTool {
	return {
		name: "count_once",
		label: "count_once",
		description: "Counts how often it ran.",
		parameters: Type.Object({}),
		execute: async () => {
			runs.push("ran");
			return { content: [{ type: "text", text: `ran ${runs.length}` }], details: undefined };
		},
	};
}

describe("omo#10832 retry.modelConfigFallback", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function toolThenUnknownProvider(
		chain: readonly string[],
		modelConfigFallback: boolean | undefined,
	): Promise<{ harness: Harness; runs: string[] }> {
		const runs: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			tools: [countingTool(runs)],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					fallbackChains: { [primary]: [...chain] },
					...(modelConfigFallback === undefined ? {} : { modelConfigFallback }),
				},
			},
		});
		harnesses.push(harness);
		registerFallbackModels(harness, "other-faux", ["faux-2"]);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("count_once", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: unknownProvider }),
			fauxAssistantMessage("rung answer"),
		]);
		await harness.session.prompt("hello");
		return { harness, runs };
	}

	it("on: continues the turn on the next rung after a tool ran, without running the tool again", async () => {
		const { harness, runs } = await toolThenUnknownProvider(["other-faux/faux-2"], true);

		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-1", "faux-2"]);
		expect(runs).toEqual(["ran"]);
		expect(harness.eventsOfType("retry_fallback_applied").map((event) => event.to)).toEqual(["other-faux/faux-2"]);
		expect(harness.session.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("on: still reports the configuration error when the hop handles the turn", async () => {
		const { harness } = await toolThenUnknownProvider(["other-faux/faux-2"], true);

		expect(harness.eventsOfType("model_config_error")).toEqual([
			{ type: "model_config_error", model: primary, provider: "faux", errorExcerpt: unknownProvider },
		]);
	});

	it("on: ends the turn when the next rung is the same model on the same provider", async () => {
		const { harness, runs } = await toolThenUnknownProvider([`${primary}:high`], true);

		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-1"]);
		expect(runs).toEqual(["ran"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(harness.session.state.messages.at(-1)).toMatchObject({
			stopReason: "error",
			errorCause: { type: "model_config" },
		});
	});

	// senpi#8557 review: the different-model rule binds the whole walk. When the other model is refused by context
	// admission, the rescan must not fall through to the failing model at another thinking level.
	it("on: never retries the failing model at another thinking level after the other model is refused", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", reasoning: true, contextWindow: 100_000, maxTokens: 64 },
				{ id: "faux-2", reasoning: true, contextWindow: 20_000, maxTokens: 64 },
			],
			settings: {
				compaction: { enabled: false },
				retry: {
					enabled: true,
					maxRetries: 3,
					baseDelayMs: 1,
					modelConfigFallback: true,
					fallbackChains: { [primary]: ["other-faux/faux-2", `${primary}:off`] },
				},
			},
		});
		harnesses.push(harness);
		registerFallbackModels(harness, "other-faux", ["faux-2"]);
		harness.session.setThinkingLevel("high");
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "long context ".repeat(8_000) }],
			timestamp: 1,
		});
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: unknownProvider }),
			fauxAssistantMessage("same model again"),
		]);

		await harness.session.prompt("hello");

		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(harness.eventsOfType("model_config_error")).toHaveLength(1);
		expect(harness.session.state.messages.at(-1)).toMatchObject({
			stopReason: "error",
			errorCause: { type: "model_config" },
		});
	});

	for (const [label, setting] of [
		["off", false],
		["unset", undefined],
	] as const) {
		it(`${label}: ends the turn with no fallback, as senpi#4282 requires`, async () => {
			const { harness, runs } = await toolThenUnknownProvider(["other-faux/faux-2"], setting);

			expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-1"]);
			expect(runs).toEqual(["ran"]);
			expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
			expect(harness.eventsOfType("model_config_error")).toHaveLength(1);
			expect(harness.session.state.messages.at(-1)).toMatchObject({
				stopReason: "error",
				errorCause: { type: "model_config", model: primary },
			});
		});
	}
});
