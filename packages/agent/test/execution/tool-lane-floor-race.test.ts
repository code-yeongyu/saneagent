// The PR review's P1 (senpi#8426): the provider rises while a lane waits for a floor's answer. The invoke must carry an
// epoch whose floor the hand acked; an ack for the older floor never lets it out at the newer epoch.
import { describe, expect, it } from "vitest";
import { batch, captured, fakeHand, frame } from "./tool-lane-fake-hand.ts";

describe("an epoch rise while a floor answer is outstanding (senpi#6034)", () => {
	it("sends nothing on the old floor's ack and stamps the invoke with the epoch the hand acked", async () => {
		const { epoch, sent, answer, settle, host } = fakeHand();
		captured(host.execute(batch("c1"), { emit: () => {} }));
		await settle();
		epoch.current = 2;
		await answer({ kind: "floor_ack", floor: 1 });
		const beforeAck = sent.map(frame);
		await answer({ kind: "floor_ack", floor: 2 });

		expect({ beforeAck, after: sent.map(frame) }).toEqual({
			beforeAck: ["floor@1", "floor@2"],
			after: ["floor@1", "floor@2", "invoke@2"],
		});
	});

	it("ignores an answer to the earlier floor once the lane asked the newer one", async () => {
		const { epoch, sent, answer, settle, host } = fakeHand();
		captured(host.execute(batch("c1"), { emit: () => {} }));
		await settle();
		epoch.current = 2;
		captured(host.execute(batch("c2"), { emit: () => {} }));
		await settle();
		await answer({ kind: "floor_ack", floor: 1 });
		const beforeAck = sent.map(frame);
		await answer({ kind: "floor_ack", floor: 2 });

		expect({ beforeAck, after: sent.map(frame) }).toEqual({
			beforeAck: ["floor@1", "floor@2"],
			after: ["floor@1", "floor@2", "invoke@2", "invoke@2"],
		});
	});

	it("stamps an abort with the epoch the hand acked, not one the provider rose to since", async () => {
		const { epoch, sent, answer, settle, host } = fakeHand();
		const controller = new AbortController();
		captured(host.execute(batch("c1"), { emit: () => {}, signal: controller.signal }));
		await settle();
		await answer({ kind: "floor_ack", floor: 1 });
		epoch.current = 2;
		controller.abort();
		await settle();

		expect(sent.map(frame)).toEqual(["floor@1", "invoke@1", "abort@1"]);
	});

	it("re-issues a stale refusal at the epoch acked last when the provider rises again during the re-issue", async () => {
		const { epoch, sent, answer, settle, host, invokes } = fakeHand();
		captured(host.execute(batch("c1"), { emit: () => {} }));
		await settle();
		await answer({ kind: "floor_ack", floor: 1 });
		const [first] = invokes();
		if (first === undefined) throw new Error("no invoke was sent");
		epoch.current = 2;
		await answer({ kind: "refused", executionId: first.executionId, reason: "epoch_fenced", epoch: 1, floor: 2 });
		epoch.current = 3;
		await answer({ kind: "floor_ack", floor: 2 });
		const beforeAck = sent.map(frame);
		await answer({ kind: "floor_ack", floor: 3 });

		expect({ beforeAck, after: sent.map(frame) }).toEqual({
			beforeAck: ["floor@1", "invoke@1", "floor@2", "floor@3"],
			after: ["floor@1", "invoke@1", "floor@2", "floor@3", "invoke@3"],
		});
	});
});
