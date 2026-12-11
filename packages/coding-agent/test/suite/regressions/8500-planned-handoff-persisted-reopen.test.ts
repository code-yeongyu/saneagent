/**
 * senpi#8500 at the persisted successor boundary: a session file as a host left it when its run was cut, reopened and
 * bound with `continued: true`. With the drain's `host-drain` hold on disk (a planned generation change), a run a
 * person-kind delivery started reaches the provider again with no client and no input; without it (a crash) the run
 * stays held, and a planned continuation that made no progress stays held naming the repeated restart (senpi#7079).
 */
import { afterEach, describe, expect, it } from "vitest";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/session-control-types.ts";
import { HOST_DRAIN_HOLD_KEY } from "../../../src/core/host-restart-continuation.ts";
import type { SessionManager } from "../../../src/core/session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../src/core/stop-resume-directive.ts";
import type { Harness } from "../harness.ts";
import { cleanupKilledMidRun, killedMidRun, reopenContinued } from "./7020-killed-mid-run-support.ts";
import { within } from "./7020-live-park-support.ts";

afterEach(cleanupKilledMidRun);

const TURN_MS = 10_000;

const SENDERS = [
	{ name: "command_line", sender: { kind: "command_line", user: "owner" } },
	{ name: "external", sender: { kind: "external", platform: "chat" } },
] as const;

const delivered =
	(sender: Readonly<Record<string, string>>) =>
	(saved: SessionManager): void => {
		saved.appendCustomMessageEntry(SESSION_CONTROL_DELIVERY_TYPE, "keep going", true, {
			delivery_id: "d-1",
			source: "session_control",
			deliverAs: "followUp",
			sender,
		});
	};

/** What the superseded generation's drain pass writes on every open session (`holdAutomaticTurns`). */
const drained = (saved: SessionManager): void => {
	saved.appendCustomEntry("session-hold", {
		op: "add",
		kind: "unattended",
		key: HOST_DRAIN_HOLD_KEY,
		pauseSeq: 1,
		at: "2026-12-10T00:00:00.000Z",
	});
};

const restartContinued = (saved: SessionManager): void => {
	saved.appendCustomMessageEntry(STOP_RESUME_CUSTOM_TYPE, "resumed", false, { resumeCause: "interrupted" });
};

const holdsOf = (h: Harness) => h.session.holds.map(({ key, data }) => ({ key, data }));

describe("a person-kind run reopened on the successor (senpi#8500)", () => {
	it.each(SENDERS)(
		"$name: a planned cut sends the next provider request with no client or input",
		async ({ sender }) => {
			const { base, file } = await killedMidRun((saved) => {
				delivered(sender)(saved);
				drained(saved);
			});
			const { h, turn } = await reopenContinued(base, file);
			await within(turn, TURN_MS, "the continued run's turn");
			expect(h.faux.state.callCount).toBe(1);
			expect(h.session.holds).toEqual([]);
		},
	);

	it.each(SENDERS)("$name: a crash cut stays held for a person", async ({ sender }) => {
		const { base, file } = await killedMidRun(delivered(sender));
		const { h } = await reopenContinued(base, file);
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(0);
		expect(holdsOf(h)).toEqual([{ key: "interrupted-run", data: undefined }]);
	});

	it("a planned continuation cut again before any progress stays held, naming the repeated restart", async () => {
		const { base, file } = await killedMidRun(
			(saved) => {
				delivered(SENDERS[1].sender)(saved);
				restartContinued(saved);
				drained(saved);
			},
			{ cutTool: false },
		);
		const { h } = await reopenContinued(base, file);
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(0);
		expect(holdsOf(h)).toEqual([{ key: "interrupted-run", data: { reason: "repeated_restart_no_progress" } }]);
	});
});
