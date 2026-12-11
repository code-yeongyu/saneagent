/**
 * senpi#5612: every `session-lifecycle` record re-serialized the run's whole open background set, so a run that kept
 * N deliveries queued wrote records growing with N and a transcript growing with N squared. Records and the live
 * snapshot name at most 32 background sources and count the rest in `backgroundOmitted`, as `childReports` does.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import { readLifecycleRecord } from "../../../src/core/lifecycle-record.ts";
import type { LifecycleWaits } from "../../../src/core/session-lifecycle-types.ts";
import type { ExtensionAPI } from "../../../src/index.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const backgroundTotal = (waits: LifecycleWaits | undefined) =>
	(waits?.background.length ?? 0) + (waits?.backgroundOmitted ?? 0);

async function oneRunQueueing(n: number) {
	let api: ExtensionAPI | undefined;
	const deliver: AgentTool = {
		name: "deliver",
		label: "deliver",
		description: "queues one followUp",
		parameters: Type.Object({}),
		execute: async () => {
			api?.sendMessage({ customType: "wake", content: "wake", display: false }, { deliverAs: "followUp" });
			return { content: [{ type: "text", text: "ok" }], details: undefined };
		},
	};
	const harness = await createHarness({
		persistSession: true,
		tools: [deliver],
		extensionFactories: [
			(pi: ExtensionAPI) => {
				api = pi;
			},
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	harness.setResponses([
		...Array.from({ length: n }, () =>
			fauxAssistantMessage([fauxToolCall("deliver", {})], { stopReason: "toolUse" }),
		),
		fauxAssistantMessage([fauxText("done")]),
	]);
	await harness.session.prompt("go");
	const records = (await harness.sessionManager.getEntries()).flatMap((entry) =>
		entry.type === "custom" && entry.customType === "session-lifecycle" ? [entry.data] : [],
	);
	const sizes = records.map((record) => Buffer.byteLength(JSON.stringify(record)));
	const waits = records.map((record) => readLifecycleRecord(record)?.waitingOn);
	return {
		bytes: sizes.reduce((sum, size) => sum + size, 0),
		largestRecord: Math.max(...sizes),
		maxNamed: Math.max(...waits.map((wait) => wait?.background.length ?? 0)),
		maxTotal: Math.max(...waits.map(backgroundTotal)),
	};
}

it("a run with N queued followUps writes records that stay the same size, and counts all N", async () => {
	// Given one running run that queues 50, 100 and 200 followUps it has not consumed yet.
	const [n50, n100, n200] = [await oneRunQueueing(50), await oneRunQueueing(100), await oneRunQueueing(200)];

	// Then every queued followUp is still a wait, by its true count, read back from the durable records.
	expect(n200.maxTotal).toBe(200);
	// But no record names more than 32 of them, so a record does not grow with the queue.
	expect(n200.maxNamed).toBe(32);
	expect(n200.largestRecord / n50.largestRecord).toBeLessThan(1.1);
	// And past the cap each further queued followUp adds the same bytes, so the transcript grows linearly in N.
	const perDelivery = (from: { bytes: number }, to: { bytes: number }, added: number) =>
		(to.bytes - from.bytes) / added;
	expect(perDelivery(n100, n200, 100) / perDelivery(n50, n100, 50)).toBeLessThan(1.1);
});
