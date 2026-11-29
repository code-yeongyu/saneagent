import { describe, expect, it } from "vitest";
import { createNotifier, line, summary } from "../terminal-monitor-notify-harness.ts";

// Defaults: rateLimitMs 5000, wakeBudget 5, wakesPerHour 12 -> the slowest pace is one wake per 300 s.
const SLOWEST_PACE_MS = 3_600_000 / 12;
const STREAM_LINES = 600;

/**
 * One matching line a second for ten minutes, every wake answered with text only (no tool call,
 * no user input). The registry drops the lines of a paused monitor, so the stream does too.
 */
function streamWithTextOnlyReplies() {
	const harness = createNotifier();
	const paused = () => harness.pauseMonitors.mock.calls.some(([ids]) => ids.includes("bash_stream"));
	for (let index = 0; index < STREAM_LINES; index += 1) {
		if (!paused()) harness.notifier.notifyEvent(line("bash_stream", "deploy log", `line-${index}`));
		harness.scheduler.advanceBy(1000);
	}
	harness.scheduler.advanceBy(SLOWEST_PACE_MS);
	return harness;
}

describe("#7682 a busy monitor stream is paced, never silenced", () => {
	it("keeps waking the session for the whole life of a busy stream answered with text only", () => {
		const { sent } = streamWithTextOnlyReplies();
		const wakes = sent.map((wake) => wake.at);

		expect(wakes.length).toBeGreaterThan(5);
		expect(wakes.at(-1)).toBeGreaterThanOrEqual((STREAM_LINES - 1) * 1000);
		for (let index = 1; index < wakes.length; index += 1) {
			expect(wakes[index]! - wakes[index - 1]!).toBeLessThanOrEqual(SLOWEST_PACE_MS);
		}
	});

	it("slows a runaway stream down instead of waking at the base rate", () => {
		const { sent } = streamWithTextOnlyReplies();
		// The base rate alone would wake ~120 times in ten minutes.
		expect(sent.length).toBeLessThanOrEqual(15);
	});

	it("returns to the base pace after a tool call or a user message", () => {
		const { notifier, scheduler, sent } = createNotifier({ settings: { coalesceWindowMs: 10, rateLimitMs: 100 } });
		for (let index = 0; index < 8; index += 1) {
			notifier.notifyEvent(line("bash_stream", "stream", `busy-${index}`));
			scheduler.advanceBy(1000);
		}
		const before = sent.length;
		notifier.noteActivity();
		notifier.notifyEvent(line("bash_stream", "stream", "after-activity"));
		scheduler.advanceBy(100);

		expect(sent).toHaveLength(before + 1);
		expect(sent.at(-1)?.message.content).toContain("after-activity");
	});

	it("delivers a completion summary at once while the stream is paced", () => {
		const { notifier, scheduler, sent } = createNotifier({ settings: { coalesceWindowMs: 10, rateLimitMs: 100 } });
		for (let index = 0; index < 8; index += 1) {
			notifier.notifyEvent(line("bash_stream", "stream", `busy-${index}`));
			scheduler.advanceBy(100);
		}
		const before = sent.length;
		notifier.notifyEvent(summary("bash_done", "build", "watcher completed (exit code 0)"));
		scheduler.advanceBy(10);

		expect(sent).toHaveLength(before + 1);
		expect(sent.at(-1)?.message.content).toContain("watcher completed (exit code 0)");
	});
});
