// The session's side of the epoch floor (S35): only the answer to a lane's latest floor decides it, a resend waits for
// the restarted hand's answer, and the gate remembers the epoch acked last for the lane's aborts and acks (senpi#8426).
import { describe, expect, it } from "vitest";
import { createEpochGate, type GateVerdict } from "../../src/execution/remote-epoch-gate.ts";

describe("session floor gate", () => {
	const ACK = { kind: "floor_ack", floor: 2 } as const;
	const REFUSED = { kind: "floor_refused", reason: "peer_unauthorized" } as const;
	const now = (verdict: Promise<GateVerdict>) => Promise.race([verdict, Promise.resolve("pending")]);
	const OPENED = { kind: "open", epoch: 2 };
	const UNAUTHORIZED = { kind: "refused", reason: "peer_unauthorized" };
	it.each([
		{
			name: "a late refusal after the ack keeps the lane open",
			steps: [ACK, REFUSED],
			resend: false,
			expected: OPENED,
			acked: 2,
		},
		{
			name: "a late ack after a refusal keeps the lane closed",
			steps: [REFUSED, ACK],
			resend: false,
			expected: UNAUTHORIZED,
			acked: undefined,
		},
		{
			name: "after a resend the lane waits for the new answer, keeping the epoch acked last",
			steps: [ACK],
			resend: true,
			expected: "pending",
			acked: 2,
		},
	])("$name", async ({ steps, resend, expected, acked }) => {
		const floors: string[] = [];
		const gate = createEpochGate(
			() => 2,
			async (lane) => void floors.push(lane),
		);
		void gate.open("s");
		for (const answer of steps) gate.answer("s", answer);
		if (resend) gate.resend();
		expect([await now(gate.open("s")), gate.acked("s")]).toEqual([expected, acked]);
		expect(floors).toEqual(resend ? ["s", "s"] : ["s"]);
	});

	it("lets the answer to a resend decide the lane, and never resends a refused lane", async () => {
		const floors: string[] = [];
		const gate = createEpochGate(
			() => 2,
			async (lane) => void floors.push(lane),
		);
		void gate.open("s");
		void gate.open("t");
		gate.answer("s", ACK);
		gate.answer("t", REFUSED);
		gate.resend();
		gate.answer("s", REFUSED);
		expect([await now(gate.open("s")), await now(gate.open("t")), floors]).toEqual([
			UNAUTHORIZED,
			UNAUTHORIZED,
			["s", "t", "s"],
		]);
	});
});
