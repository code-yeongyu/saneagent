/**
 * senpi#5889: a client branches on a refusal's code, never its text. A write into a session file that was moved away
 * or sealed (`move_session revoke`, #4004) must answer `errorCode: "session_moved_away"` with the ownership state, so a
 * client can render the session read-only and offer a copy.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SESSION_MOVED, SESSION_RELEASED } from "../../../src/core/session-move/ownership.ts";
import { gatewayFixture } from "../rpc-release-gateway-fixture.ts";
import { startReleaseHost } from "../rpc-release-host-support.ts";

/** The entry that makes the file read-only: a revoke's `session_moved`, or a move's `session_released` still in flight. */
const SEAL = {
	moved: [
		SESSION_MOVED,
		{ move_id: "move-5889", target: "", reason: "revoked", moved_at: "2026-11-05T00:00:00.000Z" },
	],
	moving: [SESSION_RELEASED, { move_id: "move-5922", target: "", reason: "move" }],
} as const;

type InputType = "prompt" | "follow_up" | "steer";
type Row = readonly [type: InputType, state: keyof typeof SEAL, fields: Record<string, unknown>];

// senpi#5922 adds the `moving` state, the `clientMessageId` path and `whenIdle: "start"` to the senpi#5889 table.
const rows: readonly Row[] = [
	["prompt", "moved", {}],
	["follow_up", "moved", {}],
	["steer", "moved", {}],
	["prompt", "moving", {}],
	["follow_up", "moving", { whenIdle: "start" }],
	["prompt", "moved", { clientMessageId: "cm-5922-prompt" }],
	["steer", "moving", { clientMessageId: "cm-5922-steer", whenIdle: "start" }],
];

describe("a write into a sealed session (senpi#5889)", () => {
	it.each(rows)(
		"#given a hosted session sealed (%s, %s) #when it is sent %j #then it is refused with session_moved_away and nothing is written",
		async (type, state, fields) => {
			// Given: a hosted session whose file gained the entry that seals it.
			await using host = await startReleaseHost(gatewayFixture().extension);
			const { sessionId, sessionPath, session } = await host.open(`sealed-${type}-${state}`);
			const [customType, data] = SEAL[state];
			session.sessionManager.appendCustomEntry(customType, data);
			const before = readFileSync(sessionPath, "utf8");

			// When: a client writes to it.
			const reply = await host.send({
				type,
				id: `write-${type}`,
				sessionId,
				message: "typed after the seal",
				...fields,
			});

			// Then: the refusal is typed, names the ownership state, and the file is untouched.
			expect(reply).toMatchObject({
				type: "response",
				command: type,
				success: false,
				errorCode: "session_moved_away",
				errorData: { state },
			});
			expect(readFileSync(sessionPath, "utf8")).toBe(before);
		},
	);

	// senpi#5922: input a Stop would hold as a notice is refused now, not answered handled and lost at delivery.
	it.each(["prompt", "follow_up", "steer"] as const)(
		"#given a stopped session sealed by a move #when a connection without interactive_user sends %s #then it is refused, not held",
		async (type) => {
			await using host = await startReleaseHost(gatewayFixture().extension);
			const { sessionId, sessionPath, session } = await host.open(`stopped-${type}`);
			await session.stop();
			expect(session.automaticInputHoldLive(), "the Stop holds automatic input").toBe(true);
			const [customType, data] = SEAL.moved;
			session.sessionManager.appendCustomEntry(customType, data);
			const before = readFileSync(sessionPath, "utf8");

			const reply = await host.send({ type, id: `held-${type}`, sessionId, message: "mail after the seal" });

			expect(reply).toMatchObject({
				type: "response",
				command: type,
				success: false,
				errorCode: "session_moved_away",
				errorData: { state: "moved" },
			});
			expect(readFileSync(sessionPath, "utf8")).toBe(before);
		},
	);
});
