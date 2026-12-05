/**
 * senpi#6258: a relayed delivery that meets input the user submitted but the runtime has not taken yet is kept by the
 * receiving engine and admitted at the next edge, so a sender on another machine never has to re-send it (and loses
 * nothing when it exits after the answer). A same-machine delivery keeps today's `held_draft` answer.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const relayed = { remoteOrigin: { deviceId: "device-6258" } };

function nextIdle(target: Harness): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = target.session.subscribe((event) => {
			if (event.type !== "agent_idle") return;
			unsubscribe();
			resolve();
		});
	});
}

describe("a relayed delivery during a submission in flight (senpi#6258)", () => {
	it("#given a submission in flight #when a relayed follow-up arrives #then it is kept, deduplicated and admitted once the input settles", async () => {
		// given
		const target = await createHarness({ persistSession: true });
		harnesses.push(target);
		target.setResponses([fauxAssistantMessage("ack")]);
		const admission = target.session.externalAdmission;
		const submission = admission.beginInput();

		// when
		const answer = admission.admit(
			{ delivery_id: "d-6258", text: "from the other machine", deliverAs: "followUp" },
			relayed,
		);
		const repeat = admission.admit(
			{ delivery_id: "d-6258", text: "from the other machine", deliverAs: "followUp" },
			relayed,
		);
		const local = admission.admit({ delivery_id: "d-local", text: "same machine", deliverAs: "followUp" });

		// then
		expect(answer).toMatchObject({ kind: "queued", queue_position: 1 });
		expect(repeat.kind).toBe("already_admitted");
		expect(local.kind).toBe("held_draft");
		expect(admission.list().pending).toEqual(["d-6258"]);

		const idle = nextIdle(target);
		submission.end();
		await idle;
		expect(admission.list()).toEqual({ pending: [], emitted: ["d-6258"] });
		const written = (await target.sessionManager.getEntries()).filter(
			(entry) => entry.type === "custom_message" && entry.customType === SESSION_CONTROL_DELIVERY_TYPE,
		);
		expect(written.map((entry) => (entry.type === "custom_message" ? entry.content : undefined))).toEqual([
			"from the other machine",
		]);
	});

	it("#given a submission in flight #when a relayed steer or a turn-pinned delivery arrives #then it is answered held_draft as before", async () => {
		const target = await createHarness({ persistSession: true });
		harnesses.push(target);
		const admission = target.session.externalAdmission;
		const submission = admission.beginInput();

		expect(admission.admit({ delivery_id: "s-6258", text: "x", deliverAs: "steer" }, relayed).kind).toBe(
			"held_draft",
		);
		expect(
			admission.admit({ delivery_id: "t-6258", text: "x", deliverAs: "followUp", expected_turn_id: 0 }, relayed)
				.kind,
		).toBe("held_draft");
		expect(admission.list().pending).toEqual([]);
		submission.end();
	});
});
