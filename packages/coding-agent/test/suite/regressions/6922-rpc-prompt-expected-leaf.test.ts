import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ControlAttachments } from "../../../src/modes/interactive/session-control-attach.ts";
import { runTuiRpcCommand } from "../../../src/modes/interactive/session-control-rpc-commands.ts";
import type { ControlConnection } from "../../../src/modes/interactive/session-control-server.ts";
import { makeSink } from "../rpc-connection-harness.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

// senpi#6922: a prompt that names the leaf it was decided at is refused with stale_leaf when the session moved,
// and nothing is appended or sent to the model; a matching or omitted leaf proceeds as before.
describe("RPC prompt that names its leaf", () => {
	const fixtures: Awaited<ReturnType<typeof createIdentityHarness>>[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});

	const setup = async () => {
		const fixture = await createIdentityHarness();
		fixtures.push(fixture);
		fixture.harness.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
			fauxAssistantMessage("third answer"),
		]);
		let providerCalls = 0;
		const stream = fixture.harness.agent.streamFunction;
		fixture.harness.agent.streamFunction = (model, context, options) => {
			providerCalls += 1;
			return stream(model, context, options);
		};
		const rpc = fixture.bind();
		const promptSettled = async (command: object) => {
			const response = await rpc.send({ type: "prompt", ...command });
			await fixture.session.waitForIdle();
			return response as { success?: boolean; errorCode?: string; error?: string };
		};
		await promptSettled({ message: "first" });
		const leaf = fixture.session.sessionManager.getLeafId();
		if (leaf === null) throw new Error("the first turn left no leaf");
		return { fixture, promptSettled, leaf, providerCalls: () => providerCalls };
	};

	it("refuses a stale expected leaf with stale_leaf and sends nothing", async () => {
		const { fixture, promptSettled, leaf, providerCalls } = await setup();
		const callsBefore = providerCalls();
		const entriesBefore = (await fixture.session.sessionManager.getEntries()).length;

		const response = await promptSettled({ message: "late", expectedLeafId: "entry-that-moved-on" });

		expect(response.success).toBe(false);
		expect(response.errorCode).toBe("stale_leaf");
		expect(response.error).toBe(`Session leaf moved (expected entry-that-moved-on, now ${leaf})`);
		expect(providerCalls()).toBe(callsBefore);
		expect((await fixture.session.sessionManager.getEntries()).length).toBe(entriesBefore);
		expect(fixture.session.sessionManager.getLeafId()).toBe(leaf);
	});

	it("runs a prompt whose expected leaf matches the current leaf", async () => {
		const { fixture, promptSettled, leaf, providerCalls } = await setup();
		const callsBefore = providerCalls();

		const response = await promptSettled({ message: "on time", expectedLeafId: leaf });

		expect(response.success).toBe(true);
		expect(providerCalls()).toBe(callsBefore + 1);
		expect(fixture.session.sessionManager.getLeafId()).not.toBe(leaf);
	});

	it("does not treat a lifecycle entry written after the turn end as a moved leaf", async () => {
		const { fixture, promptSettled, leaf, providerCalls } = await setup();
		fixture.session.sessionManager.appendCustomEntry("session-lifecycle", { state: "done" });
		expect(fixture.session.sessionManager.getLeafId()).not.toBe(leaf);
		const callsBefore = providerCalls();

		const response = await promptSettled({ message: "after done", expectedLeafId: leaf });

		expect(response.success).toBe(true);
		expect(providerCalls()).toBe(callsBefore + 1);
	});

	it("refuses an expected leaf combined with a queued delivery, sending nothing", async () => {
		const { fixture, promptSettled, leaf, providerCalls } = await setup();
		const callsBefore = providerCalls();
		const entriesBefore = (await fixture.session.sessionManager.getEntries()).length;

		for (const streamingBehavior of ["steer", "followUp"]) {
			const response = await promptSettled({ message: "queued", expectedLeafId: leaf, streamingBehavior });
			expect(response.success).toBe(false);
			expect(response.errorCode).toBe("invalid_argument");
		}
		expect(providerCalls()).toBe(callsBefore);
		expect((await fixture.session.sessionManager.getEntries()).length).toBe(entriesBefore);
	});

	it("refuses an expected leaf by name on a terminal's session-control endpoint, sending nothing", async () => {
		const { fixture, leaf, providerCalls } = await setup();
		const callsBefore = providerCalls();
		const entriesBefore = (await fixture.session.sessionManager.getEntries()).length;
		const attachments = new ControlAttachments(fixture.session, () => 0);
		const connection: ControlConnection = { id: 1, transport: makeSink().sink, send: () => {} };

		const answer = (await runTuiRpcCommand({ instanceId: "tui", session: fixture.session, attachments }, connection, {
			type: "prompt",
			id: "t-1",
			message: "from the terminal",
			expectedLeafId: leaf,
		})) as { success?: boolean; errorCode?: string } | undefined;
		await fixture.session.waitForIdle();

		expect(answer?.success).toBe(false);
		expect(answer?.errorCode).toBe("unsupported_field");
		expect(providerCalls()).toBe(callsBefore);
		expect((await fixture.session.sessionManager.getEntries()).length).toBe(entriesBefore);
	});

	it("refuses an expected leaf while a hold would keep the prompt as a notice, storing nothing", async () => {
		const { fixture, promptSettled, providerCalls } = await setup();
		fixture.session.pauseForRun({ parentSessionId: "parent", parentPauseSeq: 1, runRef: { kind: "task", id: "r1" } });
		const leaf = fixture.session.sessionManager.getLeafId();
		if (leaf === null) throw new Error("the held session has no leaf");
		const callsBefore = providerCalls();
		const entriesBefore = (await fixture.session.sessionManager.getEntries()).length;
		const holdsBefore = JSON.stringify(fixture.session.holds);

		const response = (await promptSettled({ message: "held", expectedLeafId: leaf })) as {
			success?: boolean;
			errorCode?: string;
			data?: { heldAsNotice?: boolean };
		};

		expect(response.success).toBe(false);
		expect(response.errorCode).toBe("invalid_argument");
		expect(response.data?.heldAsNotice).toBeUndefined();
		expect(JSON.stringify(fixture.session.holds)).toBe(holdsBefore);
		expect(providerCalls()).toBe(callsBefore);
		expect((await fixture.session.sessionManager.getEntries()).length).toBe(entriesBefore);
	});

	it("runs a prompt that omits the expected leaf, as before", async () => {
		const { promptSettled, providerCalls } = await setup();
		const callsBefore = providerCalls();

		const response = await promptSettled({ message: "no guard" });

		expect(response.success).toBe(true);
		expect(providerCalls()).toBe(callsBefore + 1);
	});
});
