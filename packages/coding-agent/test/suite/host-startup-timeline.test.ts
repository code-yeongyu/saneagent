/**
 * senpi#7818: a slow `host ensure` names where its time went. The answer's `startup.phases` / `startup.steps_ms`
 * are read by start-up tooling (the desktop's per-step log, QA rounds); a start whose generation files were
 * replaced by the next start left nothing else to read. Everything runs on injected clocks.
 */
import { describe, expect, it } from "vitest";
import { type StartupPhase, startStartupController } from "../../src/modes/rpc/host-startup-policy.ts";
import {
	SLOW_STARTUP_STEP_MS,
	StepTimer,
	slowStartupLines,
	startupPhaseSpans,
} from "../../src/modes/rpc/host-startup-timeline.ts";
import { virtualClock } from "./host-startup-clock-support.ts";

const INITIAL_PATH: readonly StartupPhase[] = [
	"supervisor_bootstrap",
	"supervisor_setup",
	"host_bootstrap",
	"host_runtime",
	"internal_ready",
	"observer_ready",
	"public_published",
	"presenter_resolved",
	"public_verified",
];

describe("startup timeline (senpi#7818)", () => {
	it("records each accepted phase with its time since spawn, and names the one a 20 s wait went into", () => {
		const clock = virtualClock();
		const controller = startStartupController({ launchKind: "initial", clock });
		const completions = [300, 500, 900, 20_900, 21_000, 21_100, 21_200, 21_250, 21_750];
		INITIAL_PATH.forEach((phase, index) => {
			clock.advanceTo(completions[index] ?? 0);
			expect(controller.complete(phase)).toBe("accepted");
		});
		// A replay of a completed phase adds no mark.
		expect(controller.complete("host_runtime")).toBe("ignored");

		const spans = startupPhaseSpans(controller.timeline);

		expect(spans.map((span) => span.phase)).toEqual(INITIAL_PATH);
		expect(spans[3]).toEqual({ phase: "host_runtime", at_ms: 20_900, took_ms: 20_000 });
		expect(spans[0]).toEqual({ phase: "supervisor_bootstrap", at_ms: 300, took_ms: 300 });
		expect(spans.at(-1)).toEqual({ phase: "public_verified", at_ms: 21_750, took_ms: 500 });
		const slow = slowStartupLines({}, spans);
		expect(slow).toHaveLength(1);
		expect(slow[0]).toContain("host_runtime");
	});

	it("times the ensure command's own steps, a failing one included, and flags only those at the threshold", async () => {
		let now = 0;
		const timer = new StepTimer(() => now);
		let finishProbe: () => void = () => {};
		const probe = timer.step(
			"probe_after",
			() =>
				new Promise<void>((resolve) => {
					finishProbe = resolve;
				}),
		);
		now = 10_000;
		finishProbe();
		await probe;
		await expect(
			timer.step("unit", async () => {
				now += SLOW_STARTUP_STEP_MS - 1;
				throw new Error("cgroup unreadable");
			}),
		).rejects.toThrow("cgroup unreadable");

		expect(timer.stepsMs).toEqual({ probe_after: 10_000, unit: SLOW_STARTUP_STEP_MS - 1 });
		const slow = slowStartupLines(timer.stepsMs, []);
		expect(slow).toHaveLength(1);
		expect(slow[0]).toContain("probe_after");
	});
});
