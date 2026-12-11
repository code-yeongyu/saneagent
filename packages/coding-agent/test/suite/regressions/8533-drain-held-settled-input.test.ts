import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { PreparedClientInput } from "../../../src/core/client-message-identity.ts";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/session-control-types.ts";
import { HOST_DRAIN_HOLD_KEY } from "../../../src/core/host-restart-continuation.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#8533: a draining generation holds automatic turns of every open session, so its running turn is its last
// one there. A person's input that reached the session after that turn settled but before the drain parked it
// released the hold and started a turn on the superseded generation. The input is delivered from inside the
// session's own `agent_idle` listener, the exact window between the settle and the park.

const harnesses: Harness[] = [];
afterEach(() => {
	for (const h of harnesses.splice(0)) h.cleanup();
});

async function drainedAfterOneTurn(): Promise<Harness> {
	const h = await createHarness({
		extensionFactories: [(pi) => pi.registerCommand("late-cmd", { description: "late", handler: async () => {} })],
	});
	harnesses.push(h);
	h.setResponses([fauxAssistantMessage([fauxText("first")]), fauxAssistantMessage([fauxText("late")])]);
	const unsubscribe = h.session.subscribe((event) => {
		if (event.type !== "agent_start") return;
		unsubscribe();
		h.session.holdAutomaticTurns();
	});
	return h;
}

type LateInput = (h: Harness, queued: (input: PreparedClientInput) => void) => Promise<unknown>;

const LATE: ReadonlyArray<{ name: string; mode: "steer" | "followUp"; send: LateInput }> = [
	{
		name: "prompt",
		mode: "followUp",
		send: (h, queued) =>
			h.session.prompt("late", { source: "rpc", clientMessageId: "m-late", onQueuedInput: queued }),
	},
	{
		name: "follow_up",
		mode: "followUp",
		send: (h, queued) =>
			h.session.followUp("late", undefined, { source: "rpc", clientMessageId: "m-late", onQueuedInput: queued }),
	},
	{
		name: "steer",
		mode: "steer",
		send: (h, queued) =>
			h.session.steer("late", undefined, { source: "rpc", clientMessageId: "m-late", onQueuedInput: queued }),
	},
];

describe("senpi#8533: input reaching a drained session after its last turn settled", () => {
	it.each(LATE)("$name is queued under its client id and starts no turn", async ({ mode, send }) => {
		const h = await drainedAfterOneTurn();
		const queued: PreparedClientInput[] = [];
		let late: Promise<unknown> | undefined;
		const unsubscribe = h.session.subscribe((event) => {
			if (event.type === "agent_idle" && late === undefined) late = send(h, (input) => queued.push(input));
		});
		await h.session.prompt("first", { source: "rpc" });
		await h.session.waitForIdle();
		unsubscribe();
		await late;
		await h.session.waitForIdle();

		expect(h.faux.state.callCount).toBe(1);
		expect(queued.map((input) => ({ id: input.clientMessageId, text: input.text, mode: input.mode }))).toEqual([
			{ id: "m-late", text: "late", mode },
		]);
		expect(h.session.holds.map((hold) => hold.key)).toContain("host-drain");
		expect(h.session.isSessionBusy).toBe(false);
	});

	// Input with no ledger record (an answer's follow-on carries no client id) and an extension command cannot be handed
	// to the successor, so the drained session refuses them, naming the hand-over, instead of losing them at the park.
	it.each([
		["an id-less prompt", { text: "late", clientMessageId: undefined }],
		["an extension command", { text: "/late-cmd", clientMessageId: "m-cmd" }],
	])("%s is refused and starts no turn", async (_label, input) => {
		const h = await drainedAfterOneTurn();
		const queued: PreparedClientInput[] = [];
		let late: Promise<unknown> | undefined;
		const unsubscribe = h.session.subscribe((event) => {
			if (event.type === "agent_idle" && late === undefined)
				late = h.session.prompt(input.text, {
					source: "rpc",
					...(input.clientMessageId === undefined ? {} : { clientMessageId: input.clientMessageId }),
					onQueuedInput: (prepared) => queued.push(prepared),
				});
		});
		await h.session.prompt("first", { source: "rpc" });
		await h.session.waitForIdle();
		unsubscribe();

		await expect(late).rejects.toThrow(/handing the session to its successor/);
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(1);
		expect(queued).toEqual([]);
		expect(h.session.holds.map((hold) => hold.key)).toContain("host-drain");
	});

	// Only the process that drains holds input: a session reopened elsewhere with the drain's hold record on disk still
	// runs a person's prompt (the hold is the previous generation's, not this one's).
	it("a reopened session carrying the drain's hold record still runs a person's prompt", async () => {
		const base = await createHarness({ persistSession: true });
		harnesses.push(base);
		base.sessionManager.appendCustomEntry("session-hold", {
			op: "add",
			kind: "unattended",
			key: HOST_DRAIN_HOLD_KEY,
			pauseSeq: 1,
			at: "2026-12-11T00:00:00.000Z",
		});
		const file = base.sessionManager.getSessionFile();
		if (file === undefined) throw new Error("persisted session has no file");
		const h = await createHarness({ siblingOf: base, sessionManager: SessionManager.open(file) });
		harnesses.push(h);
		h.setResponses([fauxAssistantMessage([fauxText("answered")])]);
		await h.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
		await h.session.prompt("hello", { source: "rpc" });
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(1);
	});

	it("a peer's delivery is held as a notice and starts no turn", async () => {
		const h = await drainedAfterOneTurn();
		let late: Promise<unknown> | undefined;
		const unsubscribe = h.session.subscribe((event) => {
			if (event.type === "agent_idle" && late === undefined)
				late = h.session.sendCustomMessage(
					{
						customType: SESSION_CONTROL_DELIVERY_TYPE,
						content: "late",
						display: false,
						details: { sender: { kind: "external", platform: "chat" } },
					},
					{ triggerTurn: true },
				);
		});
		await h.session.prompt("first", { source: "rpc" });
		await h.session.waitForIdle();
		unsubscribe();
		await late;
		await h.session.waitForIdle();

		expect(h.faux.state.callCount).toBe(1);
		expect(h.session.holds.map((hold) => hold.key)).toContain("host-drain");
	});
});
