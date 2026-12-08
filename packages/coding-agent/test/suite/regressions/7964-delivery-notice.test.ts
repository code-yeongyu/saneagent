import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/session-control-types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { admitExternalMessageFieldError } from "../../../src/modes/rpc/admit-external-message-wire.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";

// senpi#7964: a notice is a delivery that never starts a turn and never adds one. Its entry is written without a run (at
// once on an idle session, at the running run's next tool boundary otherwise), it goes through the same ledger as every
// delivery, and the next turn, whatever starts it, reads it.

const NOTICE = { delivery_id: "n-1", text: "NOTICE: the build is green", deliverAs: "notice" } as const;
const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function harness(options: HarnessOptions = {}): Promise<Harness> {
	const created = await createHarness({ persistSession: true, ...options });
	harnesses.push(created);
	await created.sessionManager.persistHeaderNow();
	return created;
}

function answer(text: string, seen: boolean[]): FauxResponseFactory {
	return (context) => {
		seen.push(JSON.stringify(context.messages).includes(NOTICE.text));
		return fauxAssistantMessage(text);
	};
}

function nextEvent(target: Harness, type: string): Promise<void> {
	return new Promise((resolve) => {
		const stop = target.session.subscribe((event) => {
			if (event.type !== type) return;
			stop();
			resolve();
		});
	});
}

async function noticeEntries(target: Harness) {
	return (await target.sessionManager.getEntries()).flatMap((entry) =>
		entry.type === "custom_message" && entry.customType === SESSION_CONTROL_DELIVERY_TYPE ? [entry.details] : [],
	);
}

function runsOf(target: Harness): () => number {
	let runs = 0;
	target.session.subscribe((event) => {
		if (event.type === "agent_start") runs++;
	});
	return () => runs;
}

describe("a notice delivery never starts or adds a turn (senpi#7964)", () => {
	it("is written on an idle session without a run, and the next turn's first request reads it", async () => {
		const target = await harness();
		const runs = runsOf(target);
		const written = nextEvent(target, "message_end");

		expect(target.session.externalAdmission.admit(NOTICE)).toMatchObject({ kind: "queued" });
		await written;

		expect(runs()).toBe(0);
		expect(await noticeEntries(target)).toMatchObject([{ delivery_id: "n-1", deliverAs: "notice" }]);
		expect(target.session.externalAdmission.list()).toEqual({ pending: [], emitted: ["n-1"] });
		expect(target.session.externalAdmission.admit(NOTICE).kind).toBe("already_admitted");
		const seen: boolean[] = [];
		target.setResponses([answer("ok", seen)]);
		await target.session.prompt("next");
		expect(seen).toEqual([true]);
	});

	it("joins a busy run at its next tool boundary without a turn_conflict and adds no request after it", async () => {
		const release = Promise.withResolvers<void>();
		const toolStarted = Promise.withResolvers<void>();
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				toolStarted.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const target = await harness({ tools: [waitTool] });
		const runs = runsOf(target);
		const seen: boolean[] = [];
		target.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			answer("done", seen),
			answer("never", seen),
		]);
		const run = target.session.prompt("start");
		await toolStarted.promise;

		expect(target.session.externalAdmission.admit(NOTICE)).toMatchObject({ kind: "queued" });
		release.resolve();
		await run;

		expect(seen).toEqual([true]);
		expect(target.getPendingResponseCount()).toBe(1);
		expect(runs()).toBe(1);
		expect(target.session.externalAdmission.list()).toEqual({ pending: [], emitted: ["n-1"] });
	});

	it("is held for the next turn when the busy run ends without a tool boundary, never run as a follow-up", async () => {
		const streaming = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const target = await harness();
		const runs = runsOf(target);
		const seen: boolean[] = [];
		target.setResponses([
			async () => {
				streaming.resolve();
				await finish.promise;
				return fauxAssistantMessage("only answer");
			},
			answer("never", seen),
		]);
		const run = target.session.prompt("start");
		await streaming.promise;

		expect(target.session.externalAdmission.admit(NOTICE)).toMatchObject({ kind: "queued" });
		finish.resolve();
		await run;

		expect(runs()).toBe(1);
		expect(target.getPendingResponseCount()).toBe(1);
		expect(await noticeEntries(target)).toMatchObject([{ delivery_id: "n-1", deliverAs: "notice" }]);
		expect(target.session.externalAdmission.list()).toEqual({ pending: [], emitted: ["n-1"] });
	});

	it("is taken by a session a person's Stop holds, starting nothing and releasing nothing", async () => {
		const target = await harness();
		const runs = runsOf(target);
		target.session["_engineTurnHold"].addHold("session_hold", { key: "session_hold:1", data: { localSeq: 1 } });
		const written = nextEvent(target, "message_end");

		expect(target.session.externalAdmission.admit(NOTICE)).toMatchObject({ kind: "queued" });
		await written;

		expect(runs()).toBe(0);
		expect(target.session.paused).toBe(true);
		expect(await noticeEntries(target)).toMatchObject([{ delivery_id: "n-1", deliverAs: "notice" }]);
	});

	it("is written after a restart from its custody, still without a turn", async () => {
		const original = await harness();
		vi.spyOn(original.session, "sendCustomMessage").mockResolvedValue(undefined);
		expect(original.session.externalAdmission.admit(NOTICE).kind).toBe("queued");
		const file = original.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a persistent session");
		original.session.dispose();

		const restored = await createHarness({ siblingOf: original, sessionManager: SessionManager.open(file) });
		harnesses.push(restored);
		const runs = runsOf(restored);
		await restored.session.bindExtensions({ mode: "rpc" });

		expect(runs()).toBe(0);
		expect(await noticeEntries(restored)).toMatchObject([{ delivery_id: "n-1", deliverAs: "notice" }]);
		expect(restored.session.workObligations.active.filter((record) => record.external)).toEqual([]);
	});
});

it("refuses a notice record that names a turn field on the wire, and admits a plain one", () => {
	const record = { type: "admit_external_message", deliveryId: "n-1", text: "hi", deliverAs: "notice" };
	expect(admitExternalMessageFieldError(record, 1000)).toBeUndefined();
	expect(admitExternalMessageFieldError({ ...record, whenIdle: "queue" }, 1000)).toBeDefined();
	expect(admitExternalMessageFieldError({ ...record, expectedTurnId: "3" }, 1000)).toBeDefined();
});
