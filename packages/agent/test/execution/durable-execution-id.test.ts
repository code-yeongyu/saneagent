// senpi#5867: a remote tool call's execution id comes from durable turn state, so a fresh brain that resumes a turn and
// dispatches its pending call again reaches the hand's record of that call instead of running the tool a second time.
import { describe, expect, it } from "vitest";
import { remoteExecutionId } from "../../src/execution/remote-tool-host.ts";
import { openEpochRig } from "../../src/execution/testing/epoch-harness.ts";
import { call, openHandRig } from "../../src/execution/testing/hand-harness.ts";
import { handAdapters } from "./hand-adapters.ts";

const texts = (result: {
	readonly messages: readonly { readonly content: readonly { type: string; text?: string }[] }[];
}) => result.messages.map((message) => message.content.map((part) => part.text ?? "").join(""));

describe("durable remote execution ids (senpi#5867)", () => {
	it("a fresh brain re-dispatching a pending call of the same turn joins it: the tool runs once", async () => {
		const rig = await openHandRig(handAdapters("linux"), { placement: "cross-machine" });
		rig.gateBodies();
		void rig.execute("scope", [call("call_1")], "parallel", "turn-1");
		await rig.runUntil(() => rig.bodies.length === 1, "the first brain's call is running on the hand");

		rig.replaceSession();
		const resumed = rig.execute("scope", [call("call_1")], "parallel", "turn-1");
		await rig.advance(500);
		rig.release("call_1");
		const result = await rig.settle(resumed, "the fresh brain got the call's result");

		expect(texts(result)).toEqual(["ran:call_1"]);
		expect(rig.bodies).toEqual(["scope:call_1"]);
	});

	// senpi#6043: the session took this outcome (no durable record hook: it is acknowledged once emitted), so the hand
	// dropped its result; the repeat is answered with the retention refusal, never by running the tool again. A result the
	// session did not record stays with the hand and is recovered (durable-execution-review.test.ts).
	it("a fresh brain re-dispatching a call whose result was taken gets result_expired: the tool runs once", async () => {
		const rig = await openHandRig(handAdapters("linux"), { placement: "cross-machine" });
		await rig.settle(rig.execute("scope", [call("call_1")], "parallel", "turn-1"), "the first dispatch settled");

		rig.replaceSession();
		const result = await rig.settle(
			rig.execute("scope", [call("call_1")], "parallel", "turn-1"),
			"the fresh brain got an answer",
		);

		expect(rig.bodies).toEqual(["scope:call_1"]);
		expect(texts(result)).toEqual(["The hand refused this tool call: result_expired"]);
	});

	// senpi#6043: a call still in flight across a move is joined by the new owner (durable-execution-review.test.ts).
	it("after a move, the new owner re-dispatching a taken call gets result_expired; the old owner is fenced", async () => {
		const rig = await openEpochRig(handAdapters("linux"), {
			brains: [
				{ name: "brain-a", epoch: 1 },
				{ name: "brain-b", epoch: 2 },
			],
		});
		rig.setOwner("s", "brain-a");
		await rig.settle(rig.execute("brain-a", "s", [call("call_1")], "turn-1"), "the first owner's call settled");

		rig.setOwner("s", "brain-b");
		const moved = await rig.settle(
			rig.execute("brain-b", "s", [call("call_1")], "turn-1"),
			"the new owner's re-dispatch settled",
		);
		const late = await rig.settle(
			rig.execute("brain-a", "s", [call("call_2")], "turn-1"),
			"the old owner's call settled",
		);

		expect(rig.bodies).toEqual(["s:call_1"]);
		expect(texts(moved)).toEqual(["The hand refused this tool call: result_expired"]);
		expect(texts(late)).toEqual(["The hand refused this tool call: epoch_fenced"]);
	});

	it("ids differ across sessions, turns, block indexes and calls, and are stable for the same four", () => {
		const ids = [
			remoteExecutionId({ id: "session-a", root: "/w" }, "turn-1", 0, "call_1"),
			remoteExecutionId({ id: "session-a", root: "/w" }, "turn-1", 0, "call_1"),
			remoteExecutionId({ id: "session-b", root: "/w" }, "turn-1", 0, "call_1"),
			remoteExecutionId({ id: "session-a", root: "/w" }, "turn-2", 0, "call_1"),
			remoteExecutionId({ id: "session-a", root: "/w" }, "turn-1", 1, "call_1"),
			remoteExecutionId({ id: "session-a", root: "/w" }, "turn-1", 0, "call_2"),
		];

		expect(ids[0]).toBe(ids[1]);
		expect(new Set(ids).size).toBe(5);
	});
});
