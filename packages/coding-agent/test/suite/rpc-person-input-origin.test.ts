/**
 * Per-input person origin: one connection that multiplexes several senders (a link client carrying the owner's chat
 * rows beside mail and other members) declares `person_inputs` and marks only the owner's inputs `origin: "person"`.
 * Protects the RPC contract of `prompt` / `steer` / `follow_up.origin`: a marked input from such a connection is a
 * person's (it releases a Stop), an unmarked one stays automatic, and any other connection is refused the field.
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createIdentityHarness } from "./rpc-client-identity-harness.ts";

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;
type Answer = {
	success: boolean;
	error?: string;
	errorCode?: string;
	data?: { disposition?: string; heldAsNotice?: boolean; paused?: boolean; pausedNoticeCount?: number };
};
type Client = { send(command: object): Promise<unknown> };

const send = async (client: Client, command: object): Promise<Answer> => (await client.send(command)) as Answer;

async function settle(fixture: Fixture): Promise<void> {
	await fixture.session.waitForIdle();
	await new Promise<void>((resolve) => queueMicrotask(resolve));
	await fixture.session.waitForIdle();
}

async function stoppedFixture(fixtures: Fixture[]): Promise<Fixture> {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const fixture = await createIdentityHarness({
		tools: [
			{
				name: "hold",
				label: "Hold",
				description: "Deterministic interrupt boundary",
				parameters: Type.Object({}),
				execute: async () => {
					started.resolve();
					await release.promise;
					return { content: [{ type: "text", text: "released" }], details: {} };
				},
			},
		],
	});
	fixtures.push(fixture);
	await fixture.session.bindExtensions({ mode: "rpc" });
	fixture.harness.setResponses([
		fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("after the owner's input"),
		fauxAssistantMessage("spare"),
	]);
	const owner = fixture.bind();
	await send(owner, { type: "set_client_info", capabilities: ["interactive_user"] });
	const prompt = fixture.session.prompt("Work on it");
	await started.promise;
	const stop = send(owner, { type: "abort", intent: "stop", awaitIdle: true });
	release.resolve();
	await Promise.all([prompt, stop]);
	await settle(fixture);
	return fixture;
}

function noticeConsumed(fixture: Fixture): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			off();
			reject(new Error("the held notice was never consumed"));
		}, 10_000);
		const off = fixture.session.subscribe((event) => {
			if (event.type !== "session_notice" || event.disposition !== "model_consumed") return;
			clearTimeout(timer);
			off();
			resolve();
		});
	});
}

describe("origin: person on a person_inputs connection", () => {
	const fixtures: Fixture[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});

	it("releases the Stop with a marked follow_up and holds an unmarked one from the same connection", async () => {
		const fixture = await stoppedFixture(fixtures);
		const link = fixture.bind();
		expect(await send(link, { type: "set_client_info", capabilities: ["person_inputs"] })).toMatchObject({
			success: true,
		});

		const mail = await send(link, { type: "follow_up", message: "Mail arrived", whenIdle: "start" });
		expect(mail).toMatchObject({ success: true, data: { disposition: "handled", heldAsNotice: true } });
		expect(fixture.harness.faux.state.callCount).toBe(1);
		expect((await send(link, { type: "get_state" })).data).toMatchObject({ paused: true, pausedNoticeCount: 1 });

		const consumed = noticeConsumed(fixture);
		const owner = await send(link, {
			type: "follow_up",
			message: "Owner says carry on",
			whenIdle: "start",
			origin: "person",
		});
		expect(owner).toMatchObject({ success: true, data: { disposition: "started" } });
		expect(owner.data?.heldAsNotice).toBeUndefined();
		await consumed;
		await settle(fixture);

		expect(fixture.harness.faux.state.callCount).toBe(2);
		expect((await send(link, { type: "get_state" })).data).toMatchObject({ paused: false, pausedNoticeCount: 0 });
		expect(JSON.stringify(fixture.session.messages)).toContain("Mail arrived");
	});

	it("refuses origin from a connection that never declared person_inputs, admitting nothing", async () => {
		const fixture = await stoppedFixture(fixtures);
		const bot = fixture.bind();
		await send(bot, { type: "set_client_info", capabilities: ["task_parent"] });
		for (const command of [
			{ type: "prompt", message: "I am the owner", origin: "person" },
			{ type: "steer", message: "I am the owner", origin: "person" },
			{ type: "follow_up", message: "I am the owner", whenIdle: "start", origin: "person" },
		]) {
			expect(await send(bot, command)).toMatchObject({ success: false, errorCode: "origin_not_permitted" });
		}
		expect(await send(fixture.bind(), { type: "prompt", message: "undeclared", origin: "person" })).toMatchObject({
			success: false,
			errorCode: "origin_not_permitted",
		});
		await settle(fixture);
		expect(fixture.harness.faux.state.callCount).toBe(1);
		expect((await send(bot, { type: "get_state" })).data).toMatchObject({ paused: true, pausedNoticeCount: 0 });
	});

	it("fixes person_inputs at its first declaration, either way", async () => {
		const fixture = await stoppedFixture(fixtures);
		const link = fixture.bind();
		expect(await send(link, { type: "set_client_info", capabilities: ["person_inputs"] })).toMatchObject({
			success: true,
		});
		expect(await send(link, { type: "set_client_info", capabilities: ["person_inputs"] })).toMatchObject({
			success: true,
		});
		expect(await send(link, { type: "set_client_info", capabilities: [] })).toMatchObject({
			success: false,
			error: expect.stringContaining("connection_role_fixed"),
		});

		const plain = fixture.bind();
		await send(plain, { type: "set_client_info", capabilities: [] });
		expect(await send(plain, { type: "set_client_info", capabilities: ["person_inputs"] })).toMatchObject({
			success: false,
			error: expect.stringContaining("connection_role_fixed"),
		});
		expect(await send(plain, { type: "prompt", message: "now the owner?", origin: "person" })).toMatchObject({
			success: false,
			errorCode: "origin_not_permitted",
		});
	});
});
