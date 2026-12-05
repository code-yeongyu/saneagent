import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { recoveryCarrier } from "../../../src/core/session-recovery-identity.ts";
import { toJsonEvent } from "../../../src/modes/json-event.ts";
import { subscribeSessionRecords } from "../../../src/modes/rpc/session-record-stream.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#4077: the handoff block is a structured part of the reply, so a client (the TUI, a desktop app) can
// show it collapsed and a chat client can leave it out. Protocol contract: an assistant `message_end` on the
// JSON and RPC streams carries `handoffs`, parsed from the text, which itself stays as written.
const BLOCK =
	"Ask: fix the login redirect - wanted: users land on the dashboard. For you: the redirect reads the saved path; 12 tests pass. Now: Report the fix. Next: Open the PR.";
const GPT_BLOCK = "Redirect fixed for every user. You need: 3/3 done, no blockers. Now: Report the fix. Next: none.";
const ANSWER = "The parser reads the header, then checks its length.";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

type Ends = { harness: Harness; json: object; rpc: object; raw: object };

async function replyWith(text: string): Promise<Ends> {
	const harness = await createHarness();
	harnesses.push(harness);
	const records: object[] = [];
	const unsubscribe = subscribeSessionRecords(harness.session, (record) => records.push(record));
	harness.setResponses([fauxAssistantMessage(text)]);
	await harness.session.prompt("respond");
	unsubscribe();
	const [raw] = harness.eventsOfType("message_end").filter((event) => event.message.role === "assistant");
	const rpc = records.find(
		(record) =>
			Reflect.get(record, "type") === "message_end" &&
			Reflect.get(Reflect.get(record, "message"), "role") === "assistant",
	);
	if (raw === undefined || rpc === undefined) throw new Error("no assistant message_end");
	return { harness, json: toJsonEvent(raw), rpc, raw };
}

// The host acceptance lane settles a `message_end` by its recovery carrier (senpi#4272), so the copy that adds
// `handoffs` must keep the original record's carrier.
describe("regression #4077: the handoff block is a structured part of the reply", () => {
	it("JSON and RPC message_end carry the block's typed slots; the transcript keeps the text", async () => {
		const { harness, json, rpc, raw } = await replyWith(`Done.\n\n${BLOCK}\n\nDetail after.`);
		const handoffs = [
			{
				shape: "claude",
				block: BLOCK,
				ask: "fix the login redirect",
				wanted: "users land on the dashboard.",
				forYou: "the redirect reads the saved path; 12 tests pass.",
				answer: "the redirect reads the saved path; 12 tests pass.",
				now: "Report the fix.",
				next: "Open the PR.",
				contentIndex: 0,
			},
		];
		expect(Reflect.get(json, "handoffs")).toEqual(handoffs);
		expect(Reflect.get(rpc, "handoffs")).toEqual(handoffs);
		const carrier = recoveryCarrier(raw);
		expect(carrier).toBeDefined();
		expect(recoveryCarrier(json)).toBe(carrier);
		expect(recoveryCarrier(rpc)).toBe(carrier);
		const persisted = harness.session.messages.at(-1);
		expect(persisted).toMatchObject({ content: [{ type: "text", text: `Done.\n\n${BLOCK}\n\nDetail after.` }] });
		expect(persisted).not.toHaveProperty("handoffs");
	});

	it("the GPT presets' block carries its outcome and You need slots", async () => {
		const { rpc } = await replyWith(GPT_BLOCK);
		expect(Reflect.get(rpc, "handoffs")).toEqual([
			{
				shape: "gpt",
				block: GPT_BLOCK,
				outcome: "Redirect fixed for every user.",
				youNeed: "3/3 done, no blockers.",
				answer: "Redirect fixed for every user. 3/3 done, no blockers.",
				now: "Report the fix.",
				next: "none.",
				contentIndex: 0,
			},
		]);
	});

	it("an answer without a block is emitted unchanged, with no handoffs field", async () => {
		const { json, rpc, raw } = await replyWith(ANSWER);
		expect(json).toBe(raw);
		expect(rpc).not.toHaveProperty("handoffs");
	});
});
