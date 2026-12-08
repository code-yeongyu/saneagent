/**
 * senpi#6481: input a move put back into a session (`requeueInput`, on `import` and on a `finish` give-back) was
 * listed as queued but never in the session's own queue, so no turn ever sent it. Opening the session now puts it in
 * the follow-up queue: it is counted, sent after the next turn that ends normally, exactly once, and never starts a
 * turn by itself.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { requeueInput } from "../../../src/core/session-move/requeue.ts";
import { parseMoveId } from "../../../src/core/session-move/bundle.ts";
import { createHarness, getUserTexts, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function sessionWithOneTurn(): Promise<string> {
	const first = await createHarness({ persistSession: true });
	harnesses.push(first);
	first.setResponses([fauxAssistantMessage("first reply")]);
	await first.session.prompt("first message");
	const file = first.session.sessionFile;
	if (file === undefined) throw new Error("the session has no file");
	return file;
}

async function reopen(file: string): Promise<Harness> {
	const harness = await createHarness({
		sessionManager: await SessionManager.openAsync(file),
		restoreSessionContext: true,
	});
	harnesses.push(harness);
	// Opening the pending-input store is where a session recovers its journal; this waits for exactly that.
	await harness.session.getPendingInputs();
	return harness;
}

describe("input a move put back is queued when the session is next opened (senpi#6481)", () => {
	it("is counted, sent after the next normal turn exactly once, and never starts a turn by itself", async () => {
		const file = await sessionWithOneTurn();
		const moveId = parseMoveId("move-6481");
		await requeueInput(file, moveId, ["put back"]);
		// Running the re-queue twice still queues the input once.
		await requeueInput(file, moveId, ["put back"]);

		const opened = await reopen(file);
		expect(opened.session.pendingMessageCount).toBe(1);
		expect(opened.session.isStreaming).toBe(false);

		opened.setResponses([fauxAssistantMessage("second reply"), fauxAssistantMessage("third reply")]);
		await opened.session.prompt("new message");
		expect(getUserTexts(opened).filter((text) => text === "put back")).toHaveLength(1);
		expect(getUserTexts(opened).slice(-2)).toEqual(["new message", "put back"]);
		expect(opened.session.pendingMessageCount).toBe(0);

		const again = await reopen(file);
		expect(again.session.pendingMessageCount).toBe(0);
	});
});
