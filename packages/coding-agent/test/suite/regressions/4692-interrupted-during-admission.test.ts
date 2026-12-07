import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it } from "vitest";
import { ENGINE_TURN_START_ENTRY_TYPE } from "../../../src/core/engine-turn-limit.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createHarness, getMessageText } from "../harness.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// #4692: the interruption is found after the first wake gate, by the lifecycle restore admission awaits, and the
// admission runs an actual extension handler before the second gate. Unlike #4683's pre-flagged cases, itemized sends
// must retire their original ticket and re-admit into notices.
// #4800: the interruption comes from public state, work an abandoned run consumed, never from the private ledger.
it.each([false, true])("holds an interruption discovered during admission (itemized: %s)", async (itemized) => {
	let api: ExtensionAPI | undefined;
	let beforeStarts = 0;
	const h = await createHarness({
		extensionFactories: [
			(pi) => {
				api = pi;
				pi.on("before_agent_start", () => {
					beforeStarts++;
				});
			},
		],
	});
	cleanups.push(h.cleanup);
	if (!api) throw new Error("Extension API was not loaded");
	const transcriptEntryId = h.sessionManager.appendMessage({
		role: "user",
		content: "Original request",
		timestamp: 1,
	});
	const ticket = h.session.workObligations.open("delivery:abandoned", "background").ticket();
	h.session.workObligations.consumed(ticket, { runId: "abandoned-run", transcriptEntryId });
	expect(h.session.holds).toEqual([]);
	const message = { customType: "senpi-task:completed", content: "Completed task payload", display: false };
	const send = itemized
		? Promise.resolve(
				api.sendMessage(message, {
					triggerTurn: true,
					items: [{ itemId: "one-task", producer: "senpi-task", content: "Completed task payload" }],
				}),
			)
		: h.session.sendCustomMessage(message, { triggerTurn: true });
	const receipt = await send;
	if (itemized)
		expect(receipt).toEqual([expect.objectContaining({ itemId: "one-task", disposition: "notice_persisted" })]);
	expect(h.faux.state.callCount).toBe(0);
	expect(h.session.holds.map((hold) => hold.key)).toEqual(["interrupted-run"]);
	expect(h.session.pausedNoticeCount).toBe(1);
	expect(
		(await h.sessionManager.getEntries()).filter(
			(entry) => entry.type === "custom" && entry.customType === ENGINE_TURN_START_ENTRY_TYPE,
		),
	).toEqual([]);

	h.setResponses([fauxAssistantMessage("Resumed")]);
	await h.session.resumeSession();
	expect(h.faux.state.callCount).toBe(1);
	expect(h.session.messages.filter((entry) => getMessageText(entry).includes("Completed task payload"))).toHaveLength(
		1,
	);
	expect(h.session.pausedNoticeCount).toBe(0);
	// The abandoned run's consumed record belongs to that run; this send's own obligations are retired.
	expect(h.session.workObligations.active.filter((record) => record.ticketId !== ticket)).toEqual([]);
	// The handler ran in the held admission, before the second gate; Resume invokes it again for the real turn.
	expect(beforeStarts).toBe(2);
});
