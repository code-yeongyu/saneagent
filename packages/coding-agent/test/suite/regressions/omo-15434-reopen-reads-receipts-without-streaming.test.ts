import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

// omo#15434: a reopened session restored its RPC receipts (client admissions, effect records) by streaming every entry
// of the transcript, after the load had already read every entry once. On a shared host that is the whole transcript
// parsed twice more per open. The receipts are folded during the load's own pass instead.
describe("omo#15434 reopen restores RPC receipts without streaming the transcript", () => {
	const fixtures: Awaited<ReturnType<typeof createIdentityHarness>>[] = [];
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});

	it("deduplicates a replayed client message and settles an abort receipt after reopen, with no whole-history read", async () => {
		// Given
		const fixture = await createIdentityHarness();
		fixtures.push(fixture);
		fixture.harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		const first = fixture.bind();
		const kept = { type: "prompt", message: "before", clientMessageId: "kept" };
		await first.send(kept);
		await Promise.all(first.handler.pendingPrompts());
		const aborted = await first.send({ type: "abort", effectId: "abort-1" });
		expect(aborted).toMatchObject({ success: true });
		const entries = vi.spyOn(SessionManager.prototype, "entries");
		const getEntries = vi.spyOn(SessionManager.prototype, "getEntries");

		// When
		const reopened = await fixture.reopen();
		const repeated = await reopened.send(kept);
		const effect = await reopened.send({ type: "get_effect_status", effectId: "abort-1" });
		await Promise.all(reopened.handler.pendingPrompts());

		// Then
		expect(repeated).toMatchObject({
			success: true,
			data: { admission: { clientMessageId: "kept", turnId: "1", state: "completed" } },
		});
		expect(effect).toMatchObject({
			success: true,
			data: { found: true, effect: { effectId: "abort-1", state: "done" } },
		});
		expect(entries).not.toHaveBeenCalled();
		expect(getEntries).not.toHaveBeenCalled();
	});
});
