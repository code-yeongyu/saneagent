// senpi#5870: a user abort that lands after agent_settled, while the settle handlers still run, drops the scheduled move
// before it is announced; and the late abort's source ends with its run, so the next run's move is not dropped.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { AgentAbortProvenance } from "../../../src/core/agent-abort-provenance.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { nextEvent } from "../rpc-release-host-support.ts";
import { relocationRig, stillWritableHere } from "../rpc-relocate-session-support.ts";

describe("a user abort that lands after agent_settled, before the move is announced (#5870)", () => {
	it("drops the scheduled move as aborted and announces no move", async () => {
		// Given: a settle handler that holds the settle window open until the user's abort has been handled.
		const release = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		const holdSettle: ExtensionFactory = (pi) => {
			pi.on("agent_settled", async () => {
				settled.resolve();
				await release.promise;
			});
		};
		const rig = await relocationRig({
			capabilities: ["session_relocation"],
			host: () => ({ data: { accepted: true, moveId: "mv-settle", target: "Studio" } }),
			extensionFactories: [holdSettle],
		});
		try {
			rig.harness.setResponses([
				fauxAssistantMessage([fauxToolCall("relocate_session", { target: "Studio", reason: "heavy build" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			const toolDone = nextEvent(rig.harness.session, "tool_execution_end");
			const turn = rig.harness.session.prompt("continue on Studio");
			await toolDone;
			// When: the user's abort arrives inside the settle window, after agent_settled was emitted.
			await settled.promise;
			await rig.handler.handleInputLine(JSON.stringify({ type: "abort", id: "abort-settle" }));
			release.resolve();
			await turn;
			await rig.harness.session.agent.waitForIdle();
			await rig.harness.session.waitForIdle();

			// Then: one typed correction, the session stays writable here, no relocation_due.
			const outcomes = rig.harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "session_relocation",
			);
			expect(outcomes).toEqual([
				expect.objectContaining({
					details: expect.objectContaining({ status: "dropped", reason: "aborted", moveId: "mv-settle" }),
				}),
			]);
			await stillWritableHere(rig);
			expect(rig.records.filter((record) => record.type === "relocation_due")).toEqual([]);
		} finally {
			release.resolve();
			await rig.cleanup();
		}
	});
});

describe("a late user abort's source ends with its run (#5870)", () => {
	it("starts the next run's agent_end without an abort source", () => {
		const provenance = new AgentAbortProvenance();
		const first = provenance.beginAgentEnd([], false, false);
		provenance.endAgentEnd(first);
		expect(provenance.joinOpenBoundary("user")).toEqual({ abortCurrentAgent: false, userOwned: true });
		provenance.closeAgentEndBoundary();

		const next = provenance.beginAgentEnd([], false, false);

		expect(provenance.currentSource).toBeUndefined();
		expect(next).not.toHaveProperty("abortSource");
		expect(next).not.toHaveProperty("aborted");
	});
});
