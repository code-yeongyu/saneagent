import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { getMessageText } from "./harness.ts";
import { createIdentityHarness } from "./rpc-client-identity-harness.ts";

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;
type Rpc = ReturnType<Fixture["bind"]>;
type Answer = { success: boolean; errorCode?: string; data?: Record<string, unknown> };

/**
 * senpi#7983: a person's Stop (`abort` / `interrupt` with `intent: "stop"`) with `keepQueued: true` pauses automatic
 * work as every Stop does, but the person's own queued input (`origin: "person"` on a `person_inputs` connection, or
 * input from an `interactive_user` connection) runs next, in arrival order, once the stopped turn has ended. Protects
 * the RPC contract of `keepQueued` under `intent: "stop"`, its `keptClientMessageIds` answer and the kept receipts.
 */
describe("RPC Stop { keepQueued } runs the person's queued input next", () => {
	const fixtures: Fixture[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});

	/** Provider call 0 hangs until aborted; a call listed in `gated` waits for `gates[i]`. */
	const setup = async (responses: readonly string[], gated: readonly number[] = []) => {
		const fixture = await createIdentityHarness({
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		fixtures.push(fixture);
		const { harness } = fixture;
		harness.setResponses(responses.map((text) => fauxAssistantMessage(text)));
		const entered = responses.map(() => Promise.withResolvers<void>());
		const gates = responses.map(() => Promise.withResolvers<void>());
		const requests: (typeof harness.agent.state.messages)[] = [];
		const stream = harness.agent.streamFunction;
		harness.agent.streamFunction = async (model, context, options) => {
			const index = requests.push([...context.messages]) - 1;
			entered[index]?.resolve();
			if (index === 0) {
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) resolve();
					else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
			} else if (gated.includes(index)) await gates[index]?.promise;
			return stream(model, context, options);
		};
		const owner = fixture.bind();
		const link = fixture.bind();
		const bot = fixture.bind();
		await owner.send({ type: "set_client_info", capabilities: ["interactive_user"] });
		await link.send({ type: "set_client_info", capabilities: ["person_inputs"] });
		await bot.send({ type: "set_client_info", capabilities: [] });
		await owner.send({ type: "prompt", message: "hang", clientMessageId: "hung-input" });
		await entered[0]?.promise;
		return {
			fixture,
			owner,
			link,
			bot,
			requests,
			entered: entered.map((each) => each.promise),
			open: (index: number) => gates[index]?.resolve(),
		};
	};

	const send = async (rpc: Rpc, command: object): Promise<Answer> => (await rpc.send(command)) as Answer;

	const queuePerson = async (link: Rpc, message: string, clientMessageId: string) =>
		expect(await send(link, { type: "follow_up", message, clientMessageId, origin: "person" })).toMatchObject({
			success: true,
			data: { disposition: "queued" },
		});

	const settled = async (fixture: Fixture): Promise<void> => {
		await fixture.session.waitForIdle();
		await fixture.session.waitForSettledSessionWork();
		await fixture.session.waitForIdle();
	};

	const effect = async (rpc: Rpc, effectId: string) =>
		(await send(rpc, { type: "get_effect_status", effectId })).data?.effect;

	const lastText = (request: readonly unknown[] | undefined) =>
		getMessageText(request?.at(-1) as Parameters<typeof getMessageText>[0]);

	const sentAnywhere = (requests: readonly (readonly unknown[])[], text: string) =>
		requests.some((request) => JSON.stringify(request).includes(text));

	it.each([
		{
			name: "interrupt with background stop",
			command: { type: "interrupt", intent: "stop", keepQueued: true, background: "stop" },
			answer: { interrupted: true, background: { stopped: [], failed: [] } },
		},
		{ name: "abort", command: { type: "abort", intent: "stop", keepQueued: true }, answer: {} },
	])("$name: the person's queued input runs next and an automatic notice stays held", async ({ command, answer }) => {
		const run = await setup(["never answered", "kept input answered", "spare"], [1]);
		expect((await send(run.owner, { type: "get_protocol_info" })).data?.capabilities).toContain(
			"stop_keep_person_queued",
		);
		await queuePerson(run.link, "run me next", "kept-input");

		expect(await send(run.owner, command)).toMatchObject({
			success: true,
			data: { ...answer, keptClientMessageIds: ["kept-input"] },
		});
		await run.entered[1];
		expect(lastText(run.requests[1])).toBe("run me next");
		expect(await send(run.bot, { type: "follow_up", message: "build finished", whenIdle: "start" })).toMatchObject({
			success: true,
			data: { heldAsNotice: true },
		});
		run.open(1);
		await settled(run.fixture);

		expect(run.requests).toHaveLength(2);
		expect(await effect(run.owner, "hung-input")).toMatchObject({ state: "done", outcome: { kind: "aborted" } });
		expect(await effect(run.owner, "kept-input")).toMatchObject({ state: "done", outcome: { kind: "completed" } });
		expect((await send(run.owner, { type: "get_state" })).data).toMatchObject({ paused: true, pausedNoticeCount: 1 });
		expect(sentAnywhere(run.requests, "build finished")).toBe(false);
	});

	it("answers held person inputs in arrival order before a person input sent after the Stop", async () => {
		const run = await setup(["never answered", "first answered", "second answered", "third answered", "spare"]);
		await queuePerson(run.link, "first", "first-input");
		expect(
			await send(run.owner, { type: "follow_up", message: "second", clientMessageId: "second-input" }),
		).toMatchObject({ success: true, data: { disposition: "queued" } });

		expect(await send(run.owner, { type: "abort", intent: "stop", keepQueued: true })).toMatchObject({
			success: true,
			data: { keptClientMessageIds: ["first-input", "second-input"] },
		});
		await queuePerson(run.link, "third", "third-input");
		await run.entered[3];
		await settled(run.fixture);

		expect(run.requests.slice(1).map(lastText)).toEqual(["first", "second", "third"]);
		for (const id of ["first-input", "second-input"])
			expect(await effect(run.owner, id)).toMatchObject({ state: "done", outcome: { kind: "completed" } });
	});

	// The keep is decided per input by its recorded origin, not by the connection that sends the Stop: the gateway
	// stops from its own interactive_user connection while the person's input arrived on the link's connection.
	it("runs the inputs another connection marked as the person's, in order, and holds its unmarked input", async () => {
		const run = await setup(["never answered", "first answered", "second answered", "spare"]);
		expect(
			await send(run.bot, { type: "follow_up", message: "automatic follow-up", clientMessageId: "bot-input" }),
		).toMatchObject({ success: true, data: { disposition: "queued" } });
		await queuePerson(run.link, "run me first", "kept-first");
		expect(
			await send(run.link, { type: "follow_up", message: "unmarked link input", clientMessageId: "unmarked" }),
		).toMatchObject({ success: true, data: { disposition: "queued" } });
		expect(
			await send(run.link, {
				type: "steer",
				message: "run me second",
				clientMessageId: "kept-second",
				origin: "person",
			}),
		).toMatchObject({ success: true, data: { disposition: "queued" } });

		expect(
			await send(run.owner, { type: "interrupt", intent: "stop", background: "stop", keepQueued: true }),
		).toMatchObject({ success: true, data: { keptClientMessageIds: ["kept-first", "kept-second"] } });
		await run.entered[2];
		await settled(run.fixture);

		expect(run.requests).toHaveLength(3);
		expect(run.requests.slice(1).map(lastText)).toEqual(["run me first", "run me second"]);
		expect(await effect(run.owner, "kept-second")).toMatchObject({ state: "done", outcome: { kind: "completed" } });
		expect(sentAnywhere(run.requests, "automatic follow-up")).toBe(false);
		expect(sentAnywhere(run.requests, "unmarked link input")).toBe(false);
		expect(run.fixture.session.pendingMessageCount).toBe(2);
		expect(await effect(run.owner, "bot-input")).toMatchObject({ state: "accepted" });
		expect(await effect(run.owner, "unmarked")).toMatchObject({ state: "accepted" });
		expect(await effect(run.owner, "kept-first")).toMatchObject({ state: "done", outcome: { kind: "completed" } });
		expect((await send(run.owner, { type: "get_state" })).data).toMatchObject({ paused: true });
	});

	it.each([
		{ type: "interrupt", intent: "stop", background: "stop" },
		{ type: "abort", intent: "stop", awaitIdle: true },
	])("without keepQueued, $type Stop holds the person's queued input and stays paused", async (command) => {
		const run = await setup(["never answered", "spare"]);
		await queuePerson(run.link, "wait for me", "held-input");

		const answer = await send(run.owner, command);
		expect(answer).toMatchObject({ success: true });
		expect(answer.data?.keptClientMessageIds).toBeUndefined();
		await settled(run.fixture);

		expect(run.requests).toHaveLength(1);
		expect(run.fixture.session.pendingMessageCount).toBe(1);
		expect(await effect(run.owner, "held-input")).toMatchObject({ state: "accepted" });
		expect((await send(run.owner, { type: "get_state" })).data).toMatchObject({ paused: true });
	});

	it("still refuses keepQueued with clearQueue on a Stop", async () => {
		const run = await setup(["never answered"]);
		expect(
			await send(run.owner, { type: "abort", intent: "stop", keepQueued: true, clearQueue: true }),
		).toMatchObject({ success: false, errorCode: "keep_queued_conflict" });
		expect(run.fixture.session.isStreaming).toBe(true);
	});
});
