/**
 * senpi#6074: the interactive control endpoint admits input into a session this process no longer owns. A session
 * file that was moved away (or a copy sealed by `move_session revoke`, #4004) is read-only here, so input must be
 * refused up front with the same typed `session_moved_away` refusal the RPC host sends since #5906, before any
 * turn starts. Before, the endpoint answered `started` and the write guard refused the message only later.
 * Security contract: input refused for ownership never enters admission, so it leaves no receipt to replay.
 */
import { readFileSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_MOVED, SESSION_RECLAIMED, SESSION_RELEASED } from "../../../src/core/session-move/ownership.ts";
import { controlRequest } from "../../helpers/session-control-client.ts";
import { type EndpointFixture, startEndpoint } from "../../helpers/session-control-fixture.ts";

const endpoints: EndpointFixture[] = [];

afterEach(async () => {
	for (const fixture of endpoints.splice(0)) {
		await fixture.endpoint.dispose();
		fixture.harness.cleanup();
	}
});

async function endpoint(): Promise<EndpointFixture> {
	const fixture = await startEndpoint();
	endpoints.push(fixture);
	return fixture;
}

function sealMoved(fixture: EndpointFixture): void {
	fixture.harness.session.sessionManager.appendCustomEntry(SESSION_MOVED, {
		move_id: "move-6074",
		target: "",
		reason: "revoked",
		moved_at: "2026-11-06T00:00:00.000Z",
	});
}

function releaseForMove(fixture: EndpointFixture): void {
	fixture.harness.session.sessionManager.appendCustomEntry(SESSION_RELEASED, {
		reason: "move",
		move_id: "move-6074",
		target: "",
	});
}

function sessionFileOf(fixture: EndpointFixture): string {
	const file = fixture.harness.session.sessionManager.getSessionFile();
	if (file === undefined) throw new Error("the harness session has no file");
	return file;
}

async function answer(fixture: EndpointFixture, command: Record<string, unknown>) {
	const reply = await controlRequest(fixture.socket, command);
	if (reply.kind !== "answered") throw new Error(`the endpoint closed on ${String(command.type)}`);
	return reply.record;
}

function movedAway(type: string, state: "moved" | "moving") {
	return { command: type, success: false, errorCode: "session_moved_away", errorData: { state } };
}

describe("input into a sealed session on the interactive control endpoint (senpi#6074)", () => {
	it.each([
		{ type: "prompt" },
		{ type: "follow_up" },
		{ type: "steer" },
		{ type: "follow_up", whenIdle: "start" },
		{ type: "steer", whenIdle: "start" },
	] as const)(
		"#given an idle session sealed by a move #when $type (whenIdle $whenIdle) is sent #then it is refused with session_moved_away and no turn starts",
		async (input) => {
			const fixture = await endpoint();
			sealMoved(fixture);
			const file = sessionFileOf(fixture);
			const before = readFileSync(file, "utf8");

			const reply = await answer(fixture, { ...input, id: `sealed-${input.type}`, message: "typed after the seal" });

			expect(reply).toMatchObject(movedAway(input.type, "moved"));
			await fixture.harness.session.waitForSettledSessionWork();
			expect(fixture.harness.eventsOfType("agent_start")).toEqual([]);
			expect(readFileSync(file, "utf8")).toBe(before);
		},
	);

	it("#given a session released for a move #when a prompt is sent #then the refusal names the moving state", async () => {
		const fixture = await endpoint();
		releaseForMove(fixture);

		const reply = await answer(fixture, { id: "moving-prompt", type: "prompt", message: "typed mid-move" });

		expect(reply).toMatchObject(movedAway("prompt", "moving"));
		expect(fixture.harness.eventsOfType("agent_start")).toEqual([]);
	});

	it.each([{ type: "steer" }, { type: "follow_up" }, { type: "prompt", streamingBehavior: "steer" }] as const)(
		"#given a turn in flight when the seal lands #when $type is sent #then it is refused, nothing is queued, and abort still stops the turn",
		async (input) => {
			const fixture = await endpoint();
			const { session } = fixture.harness;
			const reached = Promise.withResolvers<void>();
			fixture.harness.setResponses([
				(_context, options) =>
					new Promise((resolve) => {
						reached.resolve();
						options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("stopped")), {
							once: true,
						});
					}),
			]);
			expect(await answer(fixture, { id: "owned", type: "prompt", message: "start the turn" })).toMatchObject({
				success: true,
				data: { disposition: "started" },
			});
			await reached.promise;
			sealMoved(fixture);

			const reply = await answer(fixture, {
				...input,
				id: `busy-${input.type}`,
				message: "typed after the seal",
				expected_turn_id: session.externalAdmission.turnEpoch,
			});

			expect(reply).toMatchObject(movedAway(input.type, "moved"));
			expect(session.getQueuedInputs()).toEqual([]);
			expect(await answer(fixture, { id: "abort", type: "abort" })).toMatchObject({ success: true });
			await session.waitForSettledSessionWork();
			expect(session.isStreaming).toBe(false);
		},
	);

	it("#given a sealed session #when an empty message is sent #then the shape refusal still wins over the seal", async () => {
		const fixture = await endpoint();
		sealMoved(fixture);

		const reply = await answer(fixture, { id: "empty", type: "prompt", message: " " });

		expect(reply).toMatchObject({ success: false, errorCode: "invalid_message" });
	});

	it("#given a prompt refused mid-move #when the move is reclaimed and the same frame is sent again #then it is admitted fresh, not replayed", async () => {
		const fixture = await endpoint();
		fixture.harness.setResponses([fauxAssistantMessage("after the reclaim")]);
		releaseForMove(fixture);
		const frame = { id: "retry", type: "prompt", message: "typed mid-move", clientMessageId: "x" };
		expect(await answer(fixture, frame)).toMatchObject(movedAway("prompt", "moving"));

		fixture.harness.session.sessionManager.appendCustomEntry(SESSION_RECLAIMED, { move_id: "move-6074" });
		const reply = await answer(fixture, frame);

		expect(reply).toMatchObject({ success: true, data: { disposition: "started", clientMessageId: "x" } });
		expect(reply.data).not.toHaveProperty("replayed");
		await fixture.harness.session.waitForSettledSessionWork();
	});

	it("#given a prompt admitted before the seal #when its frame is retried after the seal #then the receipt replays", async () => {
		const fixture = await endpoint();
		fixture.harness.setResponses([fauxAssistantMessage("before the seal")]);
		const frame = { id: "first", type: "prompt", message: "before any seal", clientMessageId: "kept" };
		expect(await answer(fixture, frame)).toMatchObject({ success: true, data: { disposition: "started" } });
		await fixture.harness.session.waitForSettledSessionWork();
		sealMoved(fixture);

		const reply = await answer(fixture, frame);

		expect(reply).toMatchObject({
			success: true,
			data: { disposition: "started", clientMessageId: "kept", replayed: true },
		});
	});

	it("#given admission throws #when input is sent #then the client still gets an internal_error answer", async () => {
		const fixture = await endpoint();
		vi.spyOn(fixture.harness.session.externalAdmission, "admit").mockImplementation(() => {
			throw new Error("custody refused");
		});

		const reply = await answer(fixture, { id: "thrown", type: "steer", message: "into a failing admission" });

		expect(reply).toMatchObject({
			id: "thrown",
			command: "steer",
			success: false,
			errorCode: "internal_error",
			errorData: { detail: "custody refused" },
		});
	});

	it("#given a session this process owns #when a prompt is sent #then it is admitted and starts the turn", async () => {
		const fixture = await endpoint();

		const reply = await answer(fixture, { id: "owned-prompt", type: "prompt", message: "before any seal" });

		expect(reply).toMatchObject({ success: true, data: { disposition: "started" } });
		await fixture.harness.session.waitForSettledSessionWork();
		expect(fixture.harness.eventsOfType("agent_start").length).toBe(1);
	});
});
