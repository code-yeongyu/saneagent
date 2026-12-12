/**
 * senpi#6425 item 2: a send made after a turn ended, while its `agent_settled` handlers still run, is queued for the
 * next turn. It shows in the pending region (never as a delivered message) until settle finishes, then starts its own
 * turn; sends keep their submission order and nothing is steered into the turn that is ending.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { getAssistantTexts, getUserTexts } from "../harness.ts";
import { createLiveInteractiveMode, disposeLiveModes, ENTER } from "../live-interactive-mode-harness.ts";

afterEach(disposeLiveModes);

function rendersLine(lines: readonly string[], text: string): boolean {
	return lines.some((line) => line.trim() === text);
}

/** An extension whose first `agent_settled` handler holds until the test releases it: "settle is running". */
function heldSettle() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let settles = 0;
	const factory: ExtensionFactory = (pi) => {
		pi.on("agent_settled", async () => {
			if (settles++ > 0) return;
			entered.resolve();
			await release.promise;
		});
	};
	return { factory, entered: entered.promise, release: () => release.resolve() };
}

describe("senpi#6425 send during settle", () => {
	it("queues a send made while settle handlers run, shows it as pending, then runs it as the next turn", async () => {
		// given a turn that ended and whose agent_settled handler is still running
		const settle = heldSettle();
		const tui = await createLiveInteractiveMode({ extensionFactories: [settle.factory] });
		tui.harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
			fauxAssistantMessage("third reply"),
		]);
		const turnStarts: number[] = [];
		const thirdIdle = Promise.withResolvers<void>();
		let idles = 0;
		tui.harness.session.subscribe((event) => {
			if (event.type === "agent_start") turnStarts.push(getUserTexts(tui.harness).length);
			if (event.type === "agent_idle" && ++idles === 3) thirdIdle.resolve();
		});
		tui.type("first");
		tui.press(ENTER);
		await settle.entered;

		// when the user sends two messages before settle finishes
		tui.type("second");
		tui.press(ENTER);
		tui.type("third");
		tui.press(ENTER);

		// then neither is delivered into the ending turn: both wait in the pending region, in order
		expect(getUserTexts(tui.harness)).toEqual(["first"]);
		expect(rendersLine(tui.transcript(), "second")).toBe(false);
		expect(rendersLine(tui.transcript(), "third")).toBe(false);
		const pending = tui.pending().join("\n");
		expect(pending).toContain("second");
		expect(pending).toContain("third");
		expect(pending.indexOf("second")).toBeLessThan(pending.indexOf("third"));
		expect(turnStarts).toEqual([0]);

		// and once settle finishes they start new turns in submission order and leave the pending region
		settle.release();
		await thirdIdle.promise;
		expect(getUserTexts(tui.harness)).toEqual(["first", "second", "third"]);
		expect(getAssistantTexts(tui.harness)).toEqual(["first reply", "second reply", "third reply"]);
		expect(turnStarts).toEqual([0, 1, 2]);
		expect(tui.pending().join("\n")).not.toContain("second");
		expect(rendersLine(tui.transcript(), "second")).toBe(true);
		expect(rendersLine(tui.transcript(), "third")).toBe(true);
	});
});
