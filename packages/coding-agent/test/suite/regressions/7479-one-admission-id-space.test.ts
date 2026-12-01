import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/session-control-types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { admitExternalMessage } from "../../../src/modes/rpc/admit-external-message-command.ts";
import { startHost } from "../rpc-delegated-host-support.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

// senpi#7479: a prompt's clientMessageId and a delivery's deliveryId are one admission id space per session. The second
// arrival of an id answers the first admission whichever command carries it, a different message under the id is the
// typed conflict, and a duplicate or a conflict answer carries the outcome and the id only.

const CANARY_A = "CANARY-7479-first-message";
const CANARY_B = "CANARY-7479-second-message";
const SENDER = { kind: "agent", session_id: "CANARY-7479-sender-session", name: "CANARY-7479-sender" } as const;

/** One session-file line with every messageDigest key removed, as an engine before the digest wrote it. */
function withoutDigest(line: string): string {
	return JSON.stringify(JSON.parse(line), (key, value: unknown) => (key === "messageDigest" ? undefined : value));
}

describe("one admission id space for prompts and deliveries (senpi#7479)", () => {
	const fixtures: Awaited<ReturnType<typeof createIdentityHarness>>[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});

	const setup = async () => {
		const fixture = await createIdentityHarness();
		fixtures.push(fixture);
		fixture.harness.setResponses([
			fauxAssistantMessage("one"),
			fauxAssistantMessage("two"),
			fauxAssistantMessage("three"),
		]);
		const entries = () => fixture.session.sessionManager.getEntries();
		const userMessages = async () =>
			(await entries()).filter((entry) => entry.type === "message" && entry.message.role === "user");
		const deliveries = async () =>
			(await entries()).filter(
				(entry) => entry.type === "custom_message" && entry.customType === SESSION_CONTROL_DELIVERY_TYPE,
			);
		return { fixture, userMessages, deliveries };
	};

	const delivery = (deliveryId: string, text: string) => ({
		type: "admit_external_message",
		deliveryId,
		text,
		sender: SENDER,
		deliverAs: "followUp",
		whenIdle: "queue",
	});

	it("answers a delivery that repeats a prompt's id and text as already admitted, writing nothing", async () => {
		const { fixture, userMessages, deliveries } = await setup();
		const rpc = fixture.bind();
		await rpc.send({ type: "prompt", message: CANARY_A, clientMessageId: "x-1" });
		await Promise.all(rpc.handler.pendingPrompts());

		const reply = await rpc.send(delivery("x-1", CANARY_A));

		expect(reply).toMatchObject({ success: true, data: { kind: "already_admitted" } });
		expect(await userMessages()).toHaveLength(1);
		expect(await deliveries()).toHaveLength(0);
	});

	it("answers a prompt that repeats a delivery's id and text as its first admission, running nothing", async () => {
		const { fixture, userMessages, deliveries } = await setup();
		const rpc = fixture.bind();
		expect(await rpc.send(delivery("x-2", CANARY_A))).toMatchObject({ success: true, data: { kind: "queued" } });

		const reply = await rpc.send({ type: "prompt", message: CANARY_A, clientMessageId: "x-2" });
		await Promise.all(rpc.handler.pendingPrompts());

		expect(reply).toMatchObject({ success: true });
		expect(await userMessages()).toHaveLength(0);
		expect(JSON.stringify(reply)).not.toContain(SENDER.name);
		await rpc.send({ type: "prompt", message: "flush", clientMessageId: "x-flush" });
		await Promise.all(rpc.handler.pendingPrompts());
		expect(await deliveries()).toHaveLength(1);
		expect(await userMessages()).toHaveLength(1);
	});

	it("refuses a different message under the same id on both commands, and names neither message", async () => {
		const { fixture, userMessages, deliveries } = await setup();
		const rpc = fixture.bind();
		await rpc.send({ type: "prompt", message: CANARY_A, clientMessageId: "x-3" });
		await Promise.all(rpc.handler.pendingPrompts());

		const asDelivery = await rpc.send(delivery("x-3", CANARY_B));

		expect(asDelivery).toMatchObject({ success: true, data: { kind: "id_conflict", deliveryId: "x-3" } });
		expect(Object.keys((asDelivery as { data: object }).data).sort()).toEqual(["deliveryId", "kind"]);
		expect(await rpc.send(delivery("x-4", CANARY_A))).toMatchObject({ data: { kind: "queued" } });
		const asPrompt = await rpc.send({ type: "prompt", message: CANARY_B, clientMessageId: "x-4" });

		expect(asPrompt).toMatchObject({ success: false, errorCode: "client_message_id_conflict" });
		for (const answer of [asDelivery, asPrompt]) {
			const text = JSON.stringify(answer);
			for (const canary of [CANARY_A, CANARY_B, SENDER.name, SENDER.session_id]) expect(text).not.toContain(canary);
		}
		expect(await userMessages()).toHaveLength(1);
		expect(await deliveries()).toHaveLength(0);
	});

	it("keeps the shared book across a reopen of the session file", async () => {
		const { fixture } = await setup();
		const first = fixture.bind();
		await first.send({ type: "prompt", message: CANARY_A, clientMessageId: "x-5" });
		await Promise.all(first.handler.pendingPrompts());

		const reopened = await fixture.reopen();

		expect(await reopened.send(delivery("x-5", CANARY_A))).toMatchObject({ data: { kind: "already_admitted" } });
		expect(await reopened.send(delivery("x-5", CANARY_B))).toMatchObject({ data: { kind: "id_conflict" } });
	});

	it("reads an admission written before the digest existed: the same id answers already admitted, whatever its text", async () => {
		const { fixture } = await setup();
		const first = fixture.bind();
		await first.send({ type: "prompt", message: CANARY_A, clientMessageId: "x-old" });
		await Promise.all(first.handler.pendingPrompts());
		await fixture.session.waitForIdle();
		// An engine before senpi#7479 wrote the admission without messageDigest: take it out of the file as that engine left it.
		const file = fixture.harness.sessionManager.getSessionFile();
		if (!file) throw new Error("the fixture has no session file");
		const written = readFileSync(file, "utf8");
		const lines = written.split("\n").map((line) => (line.includes('"messageDigest"') ? withoutDigest(line) : line));
		expect(written).toContain('"messageDigest"');
		writeFileSync(file, lines.join("\n"));
		expect(readFileSync(file, "utf8")).not.toContain('"messageDigest"');

		const reopened = await fixture.reopen();

		// No digest to compare by: the id is that admission, so a different text is not refused as a conflict.
		expect(await reopened.send(delivery("x-old", CANARY_B))).toMatchObject({ data: { kind: "already_admitted" } });
		expect(await reopened.send(delivery("x-old", CANARY_A))).toMatchObject({ data: { kind: "already_admitted" } });
	});

	it("admits a delivery again once the engine cleared it unwritten, and runs it once", async () => {
		const { fixture, deliveries } = await setup();
		const rpc = fixture.bind();
		expect(await rpc.send(delivery("x-6", CANARY_A))).toMatchObject({ data: { kind: "queued" } });
		expect(await rpc.send({ type: "clear_queue" })).toMatchObject({ success: true });

		const redelivered = await rpc.send(delivery("x-6", CANARY_A));
		await rpc.send({ type: "prompt", message: "flush", clientMessageId: "x-flush-6" });
		await Promise.all(rpc.handler.pendingPrompts());

		expect(redelivered).toMatchObject({ success: true, data: { kind: "queued" } });
		expect(await deliveries()).toHaveLength(1);
	});

	it("never admits a written delivery again, on the same session object or after a reopen", async () => {
		const { fixture, deliveries } = await setup();
		const rpc = fixture.bind();
		expect(await rpc.send(delivery("x-7", CANARY_A))).toMatchObject({ data: { kind: "queued" } });
		await rpc.send({ type: "prompt", message: "flush", clientMessageId: "x-flush-7" });
		await Promise.all(rpc.handler.pendingPrompts());
		expect(await deliveries()).toHaveLength(1);
		expect(await rpc.send({ type: "clear_queue" })).toMatchObject({ success: true });

		const inProcess = await rpc.send(delivery("x-7", CANARY_A));
		const reopened = await fixture.reopen();
		const afterReopen = await reopened.send(delivery("x-7", CANARY_A));

		expect(inProcess).toMatchObject({ success: true, data: { kind: "already_admitted" } });
		expect(afterReopen).toMatchObject({ success: true, data: { kind: "already_admitted" } });
		expect(
			(await fixture.session.sessionManager.getEntries()).filter((entry) => entry.type === "custom_message"),
		).toHaveLength(1);
	});

	it("answers a duplicate of a written delivery with its turn id in process, and without one after a reopen", async () => {
		const { fixture } = await setup();
		const rpc = fixture.bind();
		expect(await rpc.send(delivery("x-8", CANARY_A))).toMatchObject({ data: { kind: "queued" } });
		await rpc.send({ type: "prompt", message: "flush", clientMessageId: "x-flush-8" });
		await Promise.all(rpc.handler.pendingPrompts());

		const inProcess = (await rpc.send(delivery("x-8", CANARY_A))) as { data: Record<string, unknown> };
		const reopened = await fixture.reopen();
		const afterReopen = (await reopened.send(delivery("x-8", CANARY_A))) as { data: Record<string, unknown> };

		expect(inProcess.data).toMatchObject({ kind: "already_admitted", turnId: expect.any(String) });
		// No turn after a reopen; the place a resend answers (senpi#7590) is null once the delivery no longer waits.
		expect(afterReopen.data).toEqual({ kind: "already_admitted", queuePosition: null });
	});

	// A session no RPC connection is bound to (an interactive terminal's peer delivery) has no prompt ledger in this
	// process: the prompts its transcript records still own their ids.
	it("refuses a different message under a recorded prompt's id on a session with no prompt ledger", async () => {
		const { fixture } = await setup();
		const rpc = fixture.bind();
		await rpc.send({ type: "prompt", message: CANARY_A, clientMessageId: "x-9" });
		await Promise.all(rpc.handler.pendingPrompts());

		const unbound = await fixture.openSettled();
		const peer = { origin: undefined, connectionOrigin: "local" } as const;
		const conflict = await admitExternalMessage(
			unbound,
			{ ...delivery("x-9", CANARY_B), type: "admit_external_message", deliverAs: "followUp", whenIdle: "queue" },
			peer,
		);
		const same = await admitExternalMessage(
			unbound,
			{ ...delivery("x-9", CANARY_A), type: "admit_external_message", deliverAs: "followUp", whenIdle: "queue" },
			peer,
		);

		expect(conflict).toEqual({ ok: true, data: { kind: "id_conflict", deliveryId: "x-9" } });
		expect(same).toMatchObject({ ok: true, data: { kind: "already_admitted" } });
	});

	it("admits ids that differ only by the class the sender derived them for, each once", async () => {
		const { fixture, deliveries } = await setup();
		const rpc = fixture.bind();

		expect(await rpc.send(delivery("owner:k-1", CANARY_A))).toMatchObject({ data: { kind: "queued" } });
		expect(await rpc.send(delivery("connector:k-1", CANARY_A))).toMatchObject({ data: { kind: "queued" } });
		await rpc.send({ type: "prompt", message: "flush", clientMessageId: "x-flush-2" });
		await Promise.all(rpc.handler.pendingPrompts());

		expect(await deliveries()).toHaveLength(2);
	});
});

// A delivery held while paused is written only as its held notice (senpi#7588). After a reopen the notice is what
// answers for it, so a different message under its id is still the conflict, on both commands (senpi#7479).
it("refuses a different message under a held delivery's id after a reopen, as a delivery and as a prompt", async () => {
	const host = await startHost();
	try {
		const manager = SessionManager.create(host.cwd, host.scratch);
		manager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		manager.appendMessage(fauxAssistantMessage("seeded"));
		manager.appendCustomEntry("session-hold", {
			op: "add",
			kind: "session_hold",
			key: "interrupted-run",
			pauseSeq: 1,
			at: "2026-12-01T00:00:00.000Z",
		});
		const peer = await host.proven();
		const open = async () => {
			const opened = await peer.send({
				type: "open_session",
				sessionPath: manager.getSessionFile(),
				attended: false,
			});
			expect(opened.success).toBe(true);
			return (opened.data as { sessionId: string }).sessionId;
		};
		const held = (sessionId: string, text: string) => peer.send({ ...delivery_("x-held", text), sessionId });
		const first = await open();
		expect(await held(first, CANARY_A)).toMatchObject({ success: true, data: { kind: "held" } });
		expect((await peer.send({ type: "close_session", sessionId: first })).success).toBe(true);

		const reopened = await open();

		expect(await held(reopened, CANARY_A)).toMatchObject({ success: true, data: { kind: "already_admitted" } });
		const conflict = await held(reopened, CANARY_B);
		expect(conflict).toMatchObject({ success: true, data: { kind: "id_conflict", deliveryId: "x-held" } });
		const asPrompt = await peer.send({
			type: "prompt",
			sessionId: reopened,
			message: CANARY_B,
			clientMessageId: "x-held",
		});
		expect(asPrompt).toMatchObject({ success: false, errorCode: "client_message_id_conflict" });
		for (const answer of [conflict, asPrompt]) expect(JSON.stringify(answer)).not.toContain(CANARY_A);
	} finally {
		await host.dispose();
	}
});

function delivery_(deliveryId: string, text: string) {
	return {
		type: "admit_external_message",
		deliveryId,
		text,
		sender: SENDER,
		deliverAs: "followUp",
	} as const;
}
