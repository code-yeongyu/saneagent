/**
 * senpi#4324: whether a record may be marked observing, whether it refreshes a session's activity and whether an idle
 * handover holds it back are read from one exhaustive effect table, so the decisions cannot drift from each other or
 * from the inbound record types. Guards the `observe: true` wire contract (docs/rpc.md, observing reads).
 */
import { describe, expect, it } from "vitest";
import { isObservingRequest } from "../../src/modes/rpc/host-observe-request.ts";
import { RPC_METHOD_CLASS } from "../../src/modes/rpc/method-classes.ts";
import { RPC_METHOD_EFFECT } from "../../src/modes/rpc/method-effects.ts";
import { refreshesSessionActivity } from "../../src/modes/rpc/session-command-activity.ts";

// Admitted as observing whatever the record says (`isObservingRequest`): they open no session and hold nothing.
const OBSERVING_UNMARKED = new Set(["warm", "drain_if_idle", "park_session"]);
const observingWhenMarked = (type: string) => isObservingRequest(JSON.stringify({ type, observe: true }));

describe("method effects (senpi#4324)", () => {
	it("agrees between the observing and activity rules for every inbound type", () => {
		const disagreements = Object.keys(RPC_METHOD_CLASS).filter(
			(type) => !OBSERVING_UNMARKED.has(type) && observingWhenMarked(type) === refreshesSessionActivity(type),
		);
		expect(disagreements).toEqual([]);
	});

	it("marks exactly the reads observing and leaves exactly their activity alone", () => {
		for (const [type, effect] of Object.entries(RPC_METHOD_EFFECT)) {
			if (!OBSERVING_UNMARKED.has(type))
				expect([type, observingWhenMarked(type)]).toEqual([type, effect === "read"]);
			expect([type, refreshesSessionActivity(type)]).toEqual([type, effect !== "read"]);
		}
	});

	it("refreshes activity for a type the table does not own", () => {
		expect(refreshesSessionActivity("zz_unclassified_probe")).toBe(true);
		expect(observingWhenMarked("zz_unclassified_probe")).toBe(false);
	});
});
