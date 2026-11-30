import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { getMessageText } from "./harness.ts";
import { createIdentityHarness } from "./rpc-client-identity-harness.ts";

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;
type Rpc = ReturnType<Fixture["bind"]>;

/**
 * `abort` / `interrupt` with `keepQueued: true` end a hung run exactly as without it, but the client input queued
 * behind that run and not yet delivered to the model stays queued and starts the next turn by itself, under its own
 * clientMessageId. Input already delivered into the aborted run keeps the `aborted` receipt.
 */
describe("RPC abort/interrupt { keepQueued }", () => {
	const fixtures: Fixture[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});

	/**
	 * Provider calls run in order: a call listed in `hung` never answers until its request is aborted, every other
	 * call answers from the faux responses. `entered[i]` resolves when call `i` reached the provider.
	 */
	const setup = async (responses: readonly string[], hung: readonly number[]) => {
		const fixture = await createIdentityHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		fixtures.push(fixture);
		const { harness } = fixture;
		harness.setResponses(responses.map((text) => fauxAssistantMessage(text)));
		const entered = responses.map(() => Promise.withResolvers<void>());
		const requests: (typeof harness.agent.state.messages)[] = [];
		const stream = harness.agent.streamFunction;
		harness.agent.streamFunction = async (model, context, options) => {
			const index = requests.push([...context.messages]) - 1;
			entered[index]?.resolve();
			if (hung.includes(index)) {
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) resolve();
					else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
			}
			return stream(model, context, options);
		};
		return { fixture, rpc: fixture.bind(), entered: entered.map((each) => each.promise), requests };
	};

	const idleAfterCalls = (fixture: Fixture, calls: number): Promise<void> => {
		const idle = Promise.withResolvers<void>();
		const unsubscribe = fixture.session.subscribe((event) => {
			if (event.type !== "agent_idle" || fixture.harness.faux.getCallLog().length < calls) return;
			unsubscribe();
			idle.resolve();
		});
		return idle.promise;
	};

	const settled = async (fixture: Fixture): Promise<void> => {
		await fixture.session.waitForIdle();
		await fixture.session.waitForSettledSessionWork();
	};

	const effect = async (rpc: Rpc, effectId: string) =>
		((await rpc.send({ type: "get_effect_status", effectId })) as { data?: { effect?: object } }).data?.effect;

	const hungTurnWithQueuedFollowUp = async () => {
		const run = await setup(["never answered", "kept input answered"], [0]);
		await run.rpc.send({ type: "prompt", message: "hang", clientMessageId: "hung-input" });
		await run.entered[0];
		expect(
			await run.rpc.send({ type: "follow_up", message: "run me next", clientMessageId: "kept-input" }),
		).toMatchObject({ success: true, data: { disposition: "queued" } });
		return run;
	};

	it.each([
		{ name: "abort", command: { type: "abort", keepQueued: true }, answer: {} },
		{ name: "interrupt", command: { type: "interrupt", keepQueued: true }, answer: { data: { interrupted: true } } },
	])(
		"$name keepQueued runs the queued follow_up in its own next turn under its clientMessageId",
		async ({ command, answer }) => {
			const { fixture, rpc, requests } = await hungTurnWithQueuedFollowUp();
			const nextTurn = idleAfterCalls(fixture, 2);

			expect(await rpc.send(command)).toMatchObject({ success: true, ...answer });
			await nextTurn;
			await settled(fixture);

			expect(fixture.harness.faux.getCallLog()).toHaveLength(2);
			expect(getMessageText(requests[1]?.at(-1))).toBe("run me next");
			expect(fixture.session.pendingMessageCount).toBe(0);
			expect(await effect(rpc, "hung-input")).toMatchObject({ state: "done", outcome: { kind: "aborted" } });
			expect(await effect(rpc, "kept-input")).toMatchObject({ state: "done", outcome: { kind: "completed" } });
			expect(fixture.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		},
	);

	it("without keepQueued the abort leaves the follow_up waiting and starts no turn (today's semantics)", async () => {
		const { fixture, rpc } = await hungTurnWithQueuedFollowUp();

		expect(await rpc.send({ type: "abort" })).toMatchObject({ success: true });
		await settled(fixture);

		expect(fixture.harness.faux.getCallLog()).toHaveLength(1);
		expect(fixture.session.pendingMessageCount).toBe(1);
		expect(await effect(rpc, "hung-input")).toMatchObject({ state: "done", outcome: { kind: "aborted" } });
		expect(await effect(rpc, "kept-input")).toMatchObject({ state: "accepted" });
	});

	it("keeps the aborted receipt for a follow_up already delivered into the aborted run", async () => {
		const gate = Promise.withResolvers<void>();
		const { fixture, rpc, entered, requests } = await setup(
			["first answered", "never answered", "kept input answered"],
			[1],
		);
		const stream = fixture.harness.agent.streamFunction;
		fixture.harness.agent.streamFunction = async (model, context, options) => {
			if (fixture.harness.faux.getCallLog().length === 0) await gate.promise;
			return stream(model, context, options);
		};
		await rpc.send({ type: "prompt", message: "first", clientMessageId: "first-input" });
		await rpc.send({ type: "follow_up", message: "delivered before the hang", clientMessageId: "delivered-input" });
		gate.resolve();
		await entered[1];
		expect(getMessageText(requests[1]?.at(-1))).toBe("delivered before the hang");
		await rpc.send({ type: "follow_up", message: "run me next", clientMessageId: "kept-input" });
		const nextTurn = idleAfterCalls(fixture, 3);

		await rpc.send({ type: "abort", keepQueued: true });
		await nextTurn;
		await settled(fixture);

		expect(requests).toHaveLength(3);
		expect(getMessageText(requests[2]?.at(-1))).toBe("run me next");
		const deliveredSends = requests[2]?.filter((message) => getMessageText(message) === "delivered before the hang");
		expect(deliveredSends).toHaveLength(1);
		expect(await effect(rpc, "delivered-input")).toMatchObject({ state: "done", outcome: { kind: "aborted" } });
		expect(await effect(rpc, "kept-input")).toMatchObject({ state: "done", outcome: { kind: "completed" } });
	});

	it.each([
		{ type: "interrupt", intent: "stop", keepQueued: true },
		{ type: "abort", intent: "stop", keepQueued: true },
		{ type: "abort", clearQueue: true, keepQueued: true },
	])("refuses $type $intent $clearQueue with keepQueued, leaving the run and its queue alone", async (command) => {
		const { fixture, rpc } = await hungTurnWithQueuedFollowUp();

		expect(await rpc.send(command)).toMatchObject({
			success: false,
			command: command.type,
			errorCode: "keep_queued_conflict",
		});
		expect(fixture.session.isStreaming).toBe(true);
		expect(fixture.session.pendingMessageCount).toBe(1);
	});
});
