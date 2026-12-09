import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import modelFallbackExtension from "../../src/core/extensions/builtin/model-fallback/index.ts";
import { MODEL_SWITCH_MARKER_TYPE, type ModelSwitchMarkerDetails } from "../../src/core/model-switch-marker.ts";
import { registerFallbackModels } from "./fallback-provider-fixture.ts";
import { createHarness, type Harness } from "./harness.ts";

// senpi#6524 / omo#13243: every fallback switch and its revert is written where the model reads it.
const primary = "faux/faux-1";
const fallback = "faux/faux-2";
const fallbackSettings = {
	retry: { enabled: true, baseDelayMs: 1, maxRetries: 0, fallbackChains: { [primary]: [fallback] } },
};
const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });

interface Marker {
	readonly content: string;
	readonly details: ModelSwitchMarkerDetails;
}

function contextMarkers(harness: Harness): Marker[] {
	return harness.session.messages.flatMap((message) =>
		message.role === "custom" &&
		message.customType === MODEL_SWITCH_MARKER_TYPE &&
		typeof message.content === "string"
			? [{ content: message.content, details: message.details as ModelSwitchMarkerDetails }]
			: [],
	);
}

/** The `custom_message` entries the session file holds, which is what a transcript reader counts. */
async function transcriptMarkers(harness: Harness): Promise<ModelSwitchMarkerDetails[]> {
	return (await harness.sessionManager.getEntries()).flatMap((entry) =>
		entry.type === "custom_message" && entry.customType === MODEL_SWITCH_MARKER_TYPE
			? [entry.details as ModelSwitchMarkerDetails]
			: [],
	);
}

describe("model fallback switch marker (senpi#6524)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("writes exactly one marker naming from, to and the reason before the fallback model answers", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1" }, { id: "faux-2" }], settings: fallbackSettings });
		harnesses.push(harness);
		harness.setResponses([overloaded(), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("fall back when the first model is overloaded");

		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ from: primary, to: fallback }]);
		const markers = contextMarkers(harness);
		expect(markers.map((marker) => marker.details)).toEqual([{ from: primary, to: fallback, reason: "fallback" }]);
		expect(markers[0]?.content).toContain(`${primary} failed`);
		expect(markers[0]?.content).toContain(`written by ${fallback}`);
		expect(await transcriptMarkers(harness)).toEqual([{ from: primary, to: fallback, reason: "fallback" }]);
		// The request the fallback model answered carried the note.
		const request = harness.faux.getCallLog().at(-1);
		expect(request?.modelId).toBe("faux-2");
		expect(JSON.stringify(request?.context.messages)).toContain(`moved this session to ${fallback}`);
	});

	it("writes a revert marker and leaves the session back on the primary model", async () => {
		let now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: { retry: { ...fallbackSettings.retry, fallbackRevertPolicy: "cooldown-expiry" } },
		});
		harnesses.push(harness);
		harness.setResponses([overloaded(), fauxAssistantMessage("fallback answer"), fauxAssistantMessage("primary")]);

		await harness.session.prompt("first");
		now += 10 * 60_000; // past the overloaded cooldown
		await harness.session.prompt("second");

		expect(harness.eventsOfType("retry_fallback_reverted")).toMatchObject([{ from: fallback, to: primary }]);
		expect(harness.session.model?.id).toBe("faux-1");
		const expected = [
			{ from: primary, to: fallback, reason: "fallback" },
			{ from: fallback, to: primary, reason: "fallback-revert" },
		];
		expect(contextMarkers(harness).map((marker) => marker.details)).toEqual(expected);
		expect(await transcriptMarkers(harness)).toEqual(expected);
		const request = harness.faux.getCallLog().at(-1);
		expect(request?.modelId).toBe("faux-1");
		expect(JSON.stringify(request?.context.messages)).toContain(`back on ${primary}`);
	});

	it("neither falls back nor writes a marker under --no-model-fallback or SENPI_NO_FALLBACK", async () => {
		const flagHarness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: fallbackSettings,
			extensionFactories: [{ factory: modelFallbackExtension }],
			extensionFlagValues: new Map([["no-model-fallback", true]]),
		});
		harnesses.push(flagHarness);
		const previous = process.env.SENPI_NO_FALLBACK;
		process.env.SENPI_NO_FALLBACK = "1";
		let environmentHarness: Harness;
		try {
			environmentHarness = await createHarness({
				models: [{ id: "faux-1" }, { id: "faux-2" }],
				settings: fallbackSettings,
			});
		} finally {
			if (previous === undefined) delete process.env.SENPI_NO_FALLBACK;
			else process.env.SENPI_NO_FALLBACK = previous;
		}
		harnesses.push(environmentHarness);

		for (const harness of [flagHarness, environmentHarness]) {
			harness.setResponses([overloaded(), fauxAssistantMessage("never reached")]);
			await harness.session.prompt("stay on the pinned model");

			expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
			expect(harness.session.model?.id).toBe("faux-1");
			expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1"]);
			expect(contextMarkers(harness)).toHaveLength(0);
			expect(await transcriptMarkers(harness)).toHaveLength(0);
		}
	});

	it("writes a marker queued while idle before a turn an extension message starts", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1" }, { id: "faux-2" }], settings: fallbackSettings });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("woken")]);
		await harness.session.prompt("first turn");
		const fallbackModel = harness.getModel("faux-2");
		if (!fallbackModel) throw new Error("Missing faux-2");
		// The retry controller's own switch callback, run while the session is idle (a revert after compaction does this).
		await (
			harness.session as unknown as {
				_retryFallback: {
					deps: {
						switchModel(model: unknown, thinking: string, reason: "fallback" | "fallback-revert"): Promise<void>;
					};
				};
			}
		)._retryFallback.deps.switchModel(fallbackModel, "off", "fallback");

		await harness.session.sendCustomMessage(
			{ customType: "extension_wake", content: "wake up", display: false },
			{ triggerTurn: true },
		);
		await harness.session.waitForSettledSessionWork();

		const request = harness.faux.getCallLog().at(-1);
		if (!request) throw new Error("Missing the woken request");
		expect(JSON.stringify(request.context.messages)).toContain(`moved this session to ${fallback}`);
		expect(await transcriptMarkers(harness)).toEqual([{ from: primary, to: fallback, reason: "fallback" }]);
	});

	it("writes the marker for a switch made at the turn start before that turn's request", async () => {
		const accountLimit =
			'429 {"error":{"type":"rate_limit_error","message":"You have hit your session limit; resets 11pm"}}';
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: { retry: { enabled: true, baseDelayMs: 1, maxRetries: 0 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: accountLimit }),
			fauxAssistantMessage("answered by the spare account"),
		]);
		// The first turn spends the account; no other provider serves yet, so it ends on the limit.
		await harness.session.prompt("first turn");
		registerFallbackModels(harness, "spare", ["faux-2"]);
		harness.settingsManager.applyOverrides({ retry: { fallbackChains: { [primary]: ["spare/faux-2"] } } });

		// The next turn starts on the spent account and is routed to the spare before its request.
		await harness.session.prompt("second turn");

		const request = harness.faux.getCallLog().at(-1);
		if (!request) throw new Error("Missing the routed request");
		expect(request.modelId).toBe("faux-2");
		expect(JSON.stringify(request.context.messages)).toContain("moved this session to spare/faux-2");
	});
});
