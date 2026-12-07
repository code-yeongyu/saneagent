/**
 * senpi#6258: a relayed delivery that meets input the user submitted but the runtime has not taken yet is kept by the
 * receiving engine and admitted at the next edge, so a sender on another machine never has to re-send it (and loses
 * nothing when it exits after the answer). A same-machine delivery keeps today's `held_draft` answer.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_HELD_PEER_DELIVERIES } from "../../../src/core/engine-turn-hold-notices.ts";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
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

	// The sender drops its copy on `queued`: custody must be committed first, as for every positive receipt (senpi#7513).
	it("#given a kept relayed follow-up #when the session unloads before the submission settles #then the reopened session delivers it once", async () => {
		// given
		const original = await createHarness({ persistSession: true });
		const file = original.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a persistent session");
		await original.sessionManager.persistHeaderNow();
		original.session.externalAdmission.beginInput();
		const delivery = { delivery_id: "d-6258-unload", text: "KEPT-ACROSS-UNLOAD", deliverAs: "followUp" } as const;
		expect(original.session.externalAdmission.admit(delivery, relayed)).toMatchObject({ kind: "queued" });

		// when
		original.session.dispose();
		const reopened = await createHarness({ siblingOf: original, sessionManager: SessionManager.open(file) });
		harnesses.push(reopened);
		reopened.setResponses([fauxAssistantMessage("received")]);
		await reopened.session.bindExtensions({ mode: "rpc" });
		await reopened.session.waitForIdle();

		// then
		const written = (await reopened.sessionManager.getEntries()).flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === SESSION_CONTROL_DELIVERY_TYPE ? [entry.content] : [],
		);
		expect(written).toEqual(["KEPT-ACROSS-UNLOAD"]);
		expect(reopened.session.externalAdmission.admit(delivery, relayed).kind).toBe("already_admitted");
	});

	// The held-delivery cap bounds kept deliveries too (senpi#7628): past it the sender keeps the excess.
	it("#given a submission in flight #when a burst of relayed follow-ups exceeds the held cap #then the next one is refused held_deliveries_full", async () => {
		// given
		const target = await createHarness({ persistSession: true });
		harnesses.push(target);
		await target.sessionManager.persistHeaderNow();
		const admission = target.session.externalAdmission;
		admission.beginInput();
		const admit = (n: number) =>
			admission.admit({ delivery_id: `burst-${n}`, text: `burst ${n}`, deliverAs: "followUp" }, relayed).kind;

		// when
		const kinds = Array.from({ length: MAX_HELD_PEER_DELIVERIES }, (_, index) => admit(index + 1));
		const excess = admit(MAX_HELD_PEER_DELIVERIES + 1);

		// then
		expect(kinds).toEqual(Array(MAX_HELD_PEER_DELIVERIES).fill("queued"));
		expect(excess).toBe("held_deliveries_full");
		expect(admission.list().pending).toHaveLength(MAX_HELD_PEER_DELIVERIES);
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
