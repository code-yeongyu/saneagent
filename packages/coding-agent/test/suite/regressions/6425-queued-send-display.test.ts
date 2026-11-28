/**
 * senpi#6425: a send that was queued, not delivered, must never look like a delivered one. Delivered input renders
 * as a user message in the transcript; queued input renders only in the pending region until it is delivered. The
 * distinction must hold through a repaint of the session (the runtime's rebind after a reload or session switch),
 * and in the window after a run ended while its settle-time extension handlers still run.
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { getUserTexts } from "../harness.ts";
import {
	createHoldTool,
	createLiveInteractiveMode,
	disposeLiveModes,
	ENTER,
	type LiveInteractiveMode,
} from "../live-interactive-mode-harness.ts";

afterEach(disposeLiveModes);

function nextEvent(tui: LiveInteractiveMode, type: string): Promise<void> {
	return new Promise<void>((resolve) => {
		const unsubscribe = tui.harness.session.subscribe((event) => {
			if (event.type !== type) return;
			unsubscribe();
			resolve();
		});
	});
}

function rendersLine(lines: readonly string[], text: string): boolean {
	return lines.some((line) => line.trim() === text);
}

describe("senpi#6425 queued send display", () => {
	it("renders input queued during a running turn in the pending region, never as a delivered message", async () => {
		// given a turn that is running a tool
		const hold = createHoldTool();
		const tui = await createLiveInteractiveMode({ tools: [hold.tool] });
		tui.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const started = hold.started();
		tui.type("delivered first");
		tui.press(ENTER);
		await started;

		// when the user sends a second message while it runs
		const queued = tui.nextReturn("prompt");
		tui.type("queued second");
		tui.press(ENTER);
		await queued;

		// then the first is a delivered message and the second waits in the pending region only
		expect(rendersLine(tui.transcript(), "delivered first")).toBe(true);
		expect(rendersLine(tui.transcript(), "queued second")).toBe(false);
		expect(tui.pending().some((line) => line.includes("queued second"))).toBe(true);
		expect(getUserTexts(tui.harness)).toEqual(["delivered first"]);

		// and a repaint of the session keeps the same split
		await tui.rebind();
		expect(rendersLine(tui.transcript(), "delivered first")).toBe(true);
		expect(rendersLine(tui.transcript(), "queued second")).toBe(false);
		expect(tui.pending().some((line) => line.includes("queued second"))).toBe(true);

		hold.release();
		await tui.harness.session.waitForIdle();
	});

	it("delivers input sent after a run ended while its settle-time handlers still run, instead of holding it as a sent-looking bubble", async () => {
		// given a run that ended while an agent_settled extension handler is still running
		let handlerStarted: () => void = () => {};
		const settleHeld = new Promise<void>((resolve) => {
			handlerStarted = resolve;
		});
		let releaseHandler: () => void = () => {};
		const tui = await createLiveInteractiveMode({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					let settles = 0;
					pi.on("agent_settled", async () => {
						settles += 1;
						if (settles > 1) return;
						handlerStarted();
						await new Promise<void>((resolve) => {
							releaseHandler = resolve;
						});
					});
				},
			],
		});
		tui.harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		tui.type("first");
		tui.press(ENTER);
		await settleHeld;
		expect(tui.harness.session.isStreaming).toBe(false);

		// when the user sends the next message
		const secondTurn = nextEvent(tui, "agent_start");
		tui.type("second");
		tui.press(ENTER);

		// then it reaches the session and starts its turn without waiting for the handler
		await secondTurn;
		await tui.harness.session.waitForIdle();
		expect(getUserTexts(tui.harness)).toEqual(["first", "second"]);
		expect(tui.harness.faux.state.callCount).toBe(2);
		expect(rendersLine(tui.transcript(), "second")).toBe(true);
		expect(tui.pending()).toEqual([]);
		releaseHandler();
	});
});
