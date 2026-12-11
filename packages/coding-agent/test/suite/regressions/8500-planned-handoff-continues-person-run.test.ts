/**
 * senpi#8500: a run a person-kind delivery started (a terminal command, or a client or connector sending for a person,
 * senpi#7768) and cut by the host's own planned generation change continues on the successor. The superseded
 * generation's drain records that change on the session as its `host-drain` hold (senpi#3114, senpi#7020); a crash
 * records nothing, so a run it cut keeps the senpi#7768 rule. A person's Stop, the provider-error rule (senpi#7449) and
 * the continuation limit (senpi#7079) hold for planned continuations too.
 */
import { describe, expect, it } from "vitest";
import type { SessionHold } from "../../../src/core/engine-turn-hold.ts";
import { ENGINE_TURN_START_ENTRY_TYPE } from "../../../src/core/engine-turn-limit.ts";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/session-control-types.ts";
import { HOST_DRAIN_HOLD_KEY, restartHoldData, restartRelease } from "../../../src/core/host-restart-continuation.ts";
import type { SessionEntry } from "../../../src/core/session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../src/core/stop-resume-directive.ts";

const entry = (fields: Record<string, unknown>): SessionEntry =>
	({ id: "e", parentId: null, timestamp: "2026-12-10T00:00:00.000Z", ...fields }) as unknown as SessionEntry;

const delivery = (sender: Record<string, unknown>): SessionEntry =>
	entry({
		type: "custom_message",
		customType: SESSION_CONTROL_DELIVERY_TYPE,
		content: "work",
		display: true,
		details: { delivery_id: "d-1", source: "session_control", deliverAs: "followUp", sender },
	});

const assistant = (stopReason: string): SessionEntry =>
	entry({ type: "message", message: { role: "assistant", content: [], stopReason } });

const continuation = (): SessionEntry =>
	entry({ type: "custom_message", customType: STOP_RESUME_CUSTOM_TYPE, details: { resumeCause: "interrupted" } });

const hold = (kind: SessionHold["kind"], key: string): SessionHold => ({
	kind,
	key,
	since: "2026-12-10T00:00:00.000Z",
	sourceCounts: {},
});

const DRAIN = hold("unattended", HOST_DRAIN_HOLD_KEY);
const INTERRUPTED = hold("session_hold", "interrupted-run");
const STOP = hold("session_hold", "session_hold:3");

const SENDERS = [
	{ name: "command_line", sender: { kind: "command_line", user: "owner" } },
	{ name: "external", sender: { kind: "external", platform: "chat" } },
] as const;

describe("a person-kind run cut by a host restart (senpi#8500)", () => {
	it.each(SENDERS)("$name: continues on the successor when the drain recorded a planned change", ({ sender }) => {
		const branch = [delivery(sender), assistant("toolUse")];
		expect(restartRelease([DRAIN, INTERRUPTED], () => branch)).toEqual({ resume: true, interruptedRun: true });
	});

	it.each(SENDERS)("$name: stays held when a crash cut it (no drain recorded)", ({ sender }) => {
		const branch = [delivery(sender), assistant("toolUse")];
		expect(restartRelease([INTERRUPTED], () => branch)).toBeUndefined();
	});

	it("a typed prompt's run cut by a planned change continues too", () => {
		const branch = [entry({ type: "message", message: { role: "user", content: "go" } }), assistant("toolUse")];
		expect(restartRelease([DRAIN, INTERRUPTED], () => branch)).toEqual({ resume: true, interruptedRun: true });
	});

	it("a person's Stop beside the planned change keeps the run held and releases only the drain hold", () => {
		const branch = [delivery(SENDERS[1].sender), assistant("toolUse")];
		expect(restartRelease([DRAIN, INTERRUPTED, STOP], () => branch)).toEqual({ release: [HOST_DRAIN_HOLD_KEY] });
	});

	it("a planned continuation of a run that had already failed at the provider stays held (senpi#7449)", () => {
		const branch = [delivery(SENDERS[1].sender), assistant("error")];
		expect(restartRelease([DRAIN, INTERRUPTED], () => branch)).toEqual({ release: [HOST_DRAIN_HOLD_KEY] });
		expect(restartHoldData(true, () => branch, true)).toEqual({ reason: "ended_on_provider_error" });
	});

	it("planned continuations stop at the limit without new input (senpi#7079)", () => {
		const branch = [
			delivery(SENDERS[1].sender),
			assistant("toolUse"),
			continuation(),
			assistant("toolUse"),
			continuation(),
			assistant("toolUse"),
			continuation(),
			assistant("toolUse"),
		];
		expect(restartRelease([DRAIN, INTERRUPTED], () => branch)).toEqual({ release: [HOST_DRAIN_HOLD_KEY] });
		expect(restartHoldData(true, () => branch, true)).toEqual({ reason: "repeated_restart_limit" });
	});

	it("an engine-started run keeps continuing after a crash, as before (senpi#7020)", () => {
		const branch = [
			entry({ type: "custom", customType: ENGINE_TURN_START_ENTRY_TYPE, data: {} }),
			assistant("toolUse"),
		];
		expect(restartRelease([INTERRUPTED], () => branch)).toEqual({ resume: true, interruptedRun: true });
	});
});
