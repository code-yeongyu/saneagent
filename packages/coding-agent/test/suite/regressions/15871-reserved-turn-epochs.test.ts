/**
 * oh-my-openagent#15871: a gateway promises each queued follow-up its own turn id. The id it reserved is the turn the
 * follow-up opens, no other turn ever takes a reserved id, and a restarted engine never issues an id again.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function idleHarness(runs: number): Promise<Harness> {
	// A peer delivery is admitted only into custody the session can persist (senpi#7513).
	const harness = await createHarness({ persistSession: true, settings: { retry: { enabled: false } } });
	harnesses.push(harness);
	harness.setResponses(Array.from({ length: runs }, (_, index) => fauxAssistantMessage(`ran ${index + 1}`)));
	return harness;
}

async function settle(harness: Harness): Promise<void> {
	await harness.session.waitForIdle();
	await harness.session.waitForSettledSessionWork();
}

describe("reserved turn epochs (oh-my-openagent#15871)", () => {
	it("starts a reserved follow-up at its reserved id and keeps every other run off reserved ids", async () => {
		const harness = await idleHarness(3);
		const admission = harness.session.externalAdmission;
		admission.reserveTurnsThrough(5);

		await harness.session.prompt("a person typing while follow-ups wait");
		await settle(harness);
		expect(admission.turnEpoch).toBe(6);

		const reserved = admission.admit({
			delivery_id: "follow-up-4",
			text: "queued follow-up",
			deliverAs: "followUp",
			start_turn_epoch: 4,
		});
		expect(reserved).toEqual({ kind: "started", turn_epoch: 4 });
		await settle(harness);
		expect(admission.turnEpoch).toBe(4);
		expect(admission.list().emitted).toContain("follow-up-4");

		await harness.session.prompt("the next ordinary turn");
		await settle(harness);
		expect(admission.turnEpoch).toBe(7);
	});

	it("answers busy and enqueues nothing while another start is pending", async () => {
		const harness = await idleHarness(1);
		const admission = harness.session.externalAdmission;

		expect(admission.admit({ delivery_id: "ordinary", text: "start", deliverAs: "followUp" }).kind).toBe("started");
		const reserved = admission.admit({
			delivery_id: "follow-up-9",
			text: "must not join",
			deliverAs: "followUp",
			start_turn_epoch: 9,
		});

		expect(reserved.kind).toBe("busy");
		expect(admission.list().pending).not.toContain("follow-up-9");
		await settle(harness);
		expect(admission.turnEpoch).toBe(1);
		expect(admission.list().emitted).toEqual(["ordinary"]);
	});

	it("refuses a reserved start whose number a run already took, so no turn id is issued twice", async () => {
		const harness = await idleHarness(2);
		const admission = harness.session.externalAdmission;

		// The run began before the gateway learned of it, and the gateway promised that same number.
		await harness.session.prompt("a person's turn");
		await settle(harness);
		expect(admission.turnEpoch).toBe(1);
		const stale = admission.admit({
			delivery_id: "follow-up-1",
			text: "promised a taken number",
			deliverAs: "followUp",
			start_turn_epoch: 1,
		});
		expect(stale).toEqual({ kind: "turn_conflict", turn_epoch: 1 });
		expect(admission.list().pending).not.toContain("follow-up-1");

		admission.restoreTurnEpoch(5);
		expect(
			admission.admit({ delivery_id: "r", text: "restored", deliverAs: "followUp", start_turn_epoch: 5 }),
		).toEqual({
			kind: "turn_conflict",
			turn_epoch: 5,
		});
		expect(admission.admit({ delivery_id: "f", text: "fresh", deliverAs: "followUp", start_turn_epoch: 6 })).toEqual({
			kind: "started",
			turn_epoch: 6,
		});
		await settle(harness);
	});

	it("never reissues an id the session issued before a restart", async () => {
		const harness = await idleHarness(1);
		const admission = harness.session.externalAdmission;

		admission.restoreTurnEpoch(9);
		expect(admission.gate().turn_epoch).toBe(9);
		await harness.session.prompt("first turn after the restart");
		await settle(harness);

		expect(admission.turnEpoch).toBe(10);
	});
});
