/**
 * senpi#8533 (security read B1 on #8538): on the successor, input a draining generation held starts exactly once, and
 * only after extension binding finished (every session_start handler, default-tools enforcement, the restart
 * continuation), whether the admission ledger restores it before binding ends or after. The session reopens settled
 * and continued with the drain's `host-drain` hold as its only hold.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { HOST_DRAIN_HOLD_KEY } from "../../../src/core/host-restart-continuation.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../harness.ts";
import { asStart, continuedStart } from "./7020-killed-mid-run-support.ts";
import { firstTurnSettled, within } from "./7020-live-park-support.ts";

const TURN_MS = 10_000;
const LATE = "late work";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const h of harnesses.splice(0).reverse()) h.cleanup();
});

/** A settled session file as the draining generation parked it: the drain hold on disk, the late input in its ledger. */
async function parkedUnderDrain(): Promise<{ base: Harness; file: string }> {
	const base = await createHarness({ persistSession: true });
	harnesses.push(base);
	const saved = base.sessionManager;
	saved.appendMessage({ role: "user", content: "Original request", timestamp: 1 });
	saved.appendMessage(fauxAssistantMessage("Previous answer"));
	saved.appendCustomEntry("session-hold", {
		op: "add",
		kind: "unattended",
		key: HOST_DRAIN_HOLD_KEY,
		pauseSeq: 1,
		at: "2026-12-10T00:00:00.000Z",
	});
	const file = saved.getSessionFile();
	if (!file) throw new Error("the parked session has no file");
	return { base, file };
}

/** The successor's reopen with a session_start handler that settles only when the test lets it. */
async function reopenWithSlowStart(base: Harness, file: string) {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	let startSettled = false;
	const startedWhileBinding: boolean[] = [];
	const slowStart = (pi: ExtensionAPI): void => {
		pi.on("session_start", async () => {
			entered.resolve();
			await gate.promise;
			startSettled = true;
		});
	};
	const h = await createHarness({
		siblingOf: base,
		sessionManager: SessionManager.open(file),
		sessionStartEvent: asStart(continuedStart),
		extensionFactories: [slowStart],
	});
	harnesses.push(h);
	h.setResponses([
		() => {
			startedWhileBinding.push(!startSettled);
			return fauxAssistantMessage("done");
		},
	]);
	const turn = firstTurnSettled(h.session);
	const bound = h.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	return { h, turn, bound, entered: entered.promise, release: gate.resolve, startedWhileBinding };
}

/** What `ClientAdmissions.restore` does with the ledger's queued record. */
async function ledgerRestores(h: Harness): Promise<void> {
	await h.session.restoreQueuedInput({ text: LATE, mode: "followUp", enqueueOrder: 1, clientMessageId: "m-late" });
	h.session.queuedInputRestored();
}

describe("senpi#8533 the successor starts handed-over input once, after binding", () => {
	it("the ledger restores before binding ends: the turn waits for session_start", async () => {
		const { base, file } = await parkedUnderDrain();
		const { h, turn, bound, entered, release, startedWhileBinding } = await reopenWithSlowStart(base, file);
		await entered;
		await ledgerRestores(h);
		// Starting the input releases the drain hold; while session_start runs it must still stand.
		expect(h.session.holds.map(({ key }) => key)).toEqual([HOST_DRAIN_HOLD_KEY]);
		release();
		await bound;
		await within(turn, TURN_MS, "the handed-over turn");
		await h.session.waitForIdle();

		expect(startedWhileBinding).toEqual([false]);
		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.holds).toEqual([]);
	});

	it("the ledger restores after binding ended: the turn still starts", async () => {
		const { base, file } = await parkedUnderDrain();
		const { h, turn, bound, release, startedWhileBinding } = await reopenWithSlowStart(base, file);
		release();
		await bound;
		await ledgerRestores(h);
		await within(turn, TURN_MS, "the handed-over turn");
		await h.session.waitForIdle();

		expect(startedWhileBinding).toEqual([false]);
		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.holds).toEqual([]);
	});
});
