import { describe, expect, it } from "vitest";
import { TerminalManager } from "../../src/core/extensions/builtin/terminal/manager.ts";
import { MonitorRegistry } from "../../src/core/extensions/builtin/terminal/monitor-registry.ts";
import type { TerminalToolContext } from "../../src/core/extensions/builtin/terminal/tools/context.ts";
import { createMonitorTool } from "../../src/core/extensions/builtin/terminal/tools/monitor.ts";
import { createNotifier, line, summary } from "./terminal-monitor-notify-harness.ts";

describe("terminal monitor event delivery", () => {
	it("coalesces a burst into one wake containing each event line", () => {
		const { notifier, scheduler, sent } = createNotifier();
		for (let index = 1; index <= 10; index++) notifier.notifyEvent(line("bash_1", "build", `line-${index}`));

		scheduler.advanceBy(2000);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message).toEqual({
			customType: "senpi-monitor:notification",
			content: expect.stringContaining("Monitor event(build): line-1\nline-2"),
			display: false,
			details: {
				monitors: [{ id: "bash_1", description: "build", eventCount: 10, kinds: ["line"] }],
			},
		});
		expect(sent[0]?.message.content).toContain("line-10");
		expect(sent[0]?.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
	});

	it("queues monitor events as a follow-up in next-turn mode", () => {
		const { notifier, scheduler, sent } = createNotifier({ mode: "next-turn" });
		notifier.notifyEvent(line("bash_next", "next", "queued"));
		scheduler.advanceBy(2000);
		expect(sent[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	});

	it("keeps paced next-turn wakes as follow-ups", () => {
		const { notifier, scheduler, sent } = createNotifier({
			mode: "next-turn",
			settings: { coalesceWindowMs: 10, rateLimitMs: 100, wakeBudget: 1 },
		});
		for (let index = 1; index <= 3; index++) {
			notifier.notifyEvent(line("bash_next_paced", "next-paced", `wake-${index}`));
			scheduler.advanceBy(150);
		}
		scheduler.advanceBy(1000);

		expect(sent.map(({ at }) => at)).toEqual([10, 210, 610]);
		expect(sent.every(({ options }) => options?.deliverAs === "followUp")).toBe(true);
	});

	it("paces every monitor in the session once the streak passes the budget, holding no line back for good", () => {
		const { notifier, scheduler, sent } = createNotifier({
			settings: { coalesceWindowMs: 10, rateLimitMs: 100, wakeBudget: 1 },
		});
		notifier.notifyEvent(line("A", "noisy", "wake-1"));
		scheduler.advanceBy(10);
		notifier.notifyEvent(line("B", "quiet", "still-running"));
		scheduler.advanceBy(150);
		expect(sent).toHaveLength(1);

		scheduler.advanceBy(50);
		expect(sent).toHaveLength(2);
		expect(sent[1]?.at).toBe(210);
		expect(sent[1]?.message.content).toContain("Monitor event(quiet): still-running");
	});

	it("enforces the per-monitor rate limit while retaining an overflow event for the next wake", () => {
		const { notifier, scheduler, sent } = createNotifier();
		notifier.notifyEvent(line("bash_rate", "rate", "first"));
		scheduler.advanceBy(2000);
		notifier.notifyEvent(line("bash_rate", "rate", "second"));
		scheduler.advanceBy(2000);
		expect(sent).toHaveLength(1);

		scheduler.advanceBy(3000);
		expect(sent).toHaveLength(2);
		expect(sent[1]?.message.content).toContain("second");
	});

	it("breaks the wake streak after a gap longer than twice the rate limit", () => {
		const { notifier, scheduler, sent } = createNotifier({
			settings: { coalesceWindowMs: 10, rateLimitMs: 100, wakeBudget: 2 },
		});
		for (let index = 1; index <= 3; index++) {
			notifier.notifyEvent(line("bash_progress", "progress", `step-${index}`));
			scheduler.advanceBy(10);
			if (index < 3) scheduler.advanceBy(201);
		}

		expect(sent.map(({ at }) => at)).toEqual([10, 221, 432]);
	});

	it("coalesces monitors that fire in the same wake window", () => {
		const { notifier, scheduler, sent } = createNotifier();
		notifier.notifyEvent(line("bash_a", "compile", "READY"));
		notifier.notifyEvent(line("bash_b", "logs", "ERROR"));
		scheduler.advanceBy(2000);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.content).toContain("Monitor event(compile): READY");
		expect(sent[0]?.message.content).toContain("Monitor event(logs): ERROR");
	});

	it("caps a wake at 50 lines and 4KB, summarizing overflow that remains peekable", () => {
		const { notifier, scheduler, sent } = createNotifier();
		for (let index = 1; index <= 52; index++) notifier.notifyEvent(line("bash_cap", "cap", `event-${index}`));
		scheduler.advanceBy(2000);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.message.content).toContain("event-50");
		expect(sent[0]?.message.content).toContain("2 additional event lines omitted; peek bash_output");
		expect(sent[0]?.message.content.length).toBeLessThanOrEqual(4096);

		const oversized = createNotifier();
		for (let index = 1; index <= 3; index++) {
			oversized.notifier.notifyEvent(line("bash_bytes", "bytes", "x".repeat(3000)));
		}
		oversized.scheduler.advanceBy(2000);
		expect(oversized.sent[0]?.message.content.length).toBeLessThanOrEqual(4096);
		expect(oversized.sent[0]?.message.content).toContain("additional event lines omitted");
	});

	it("doubles the gap after five consecutive monitor wakes and returns to the base rate on rearm", () => {
		const { notifier, scheduler, sent } = createNotifier();
		for (let index = 1; index <= 9; index++) {
			notifier.notifyEvent(line("bash_budget", "budget", `wake-${index}`));
			scheduler.advanceBy(5000);
		}
		scheduler.advanceBy(60_000);

		expect(sent.map(({ at }) => at)).toEqual([2000, 7000, 12_000, 17_000, 22_000, 32_000, 52_000]);
		expect(sent.at(-1)?.message.content).toContain("wake-9");

		notifier.rearm("bash_budget");
		const rearmedAt = scheduler.now();
		notifier.notifyEvent(line("bash_budget", "budget", "resumed"));
		scheduler.advanceBy(2000);
		expect(sent.at(-1)?.at).toBe(rearmedAt + 2000);
		expect(sent.at(-1)?.message.content).toContain("resumed");
	});

	it("delivers an exit summary even when the injection queue is full", () => {
		const { notifier, scheduler, sent } = createNotifier({
			settings: { coalesceWindowMs: 10, rateLimitMs: 5000, maxLinesPerInjection: 1, wakeBudget: 5 },
		});
		notifier.notifyEvent(line("A", "noisy", "busy"));
		notifier.notifyEvent(summary("B", "done-b", "watcher completed (exit code 0)"));
		scheduler.advanceBy(10);

		expect(sent.some(({ message }) => message.content.includes("watcher completed (exit code 0)"))).toBe(true);
	});

	it("delivers a summary that arrives while its own monitor is rate-limited and the queue is full", () => {
		const { notifier, scheduler, sent } = createNotifier({
			settings: { coalesceWindowMs: 10, rateLimitMs: 5000, maxLinesPerInjection: 1, wakeBudget: 5 },
		});
		notifier.notifyEvent(line("A", "running", "started"));
		scheduler.advanceBy(10);
		notifier.notifyEvent(line("B", "noisy", "busy"));
		notifier.notifyEvent(summary("A", "running", "watcher completed (exit code 0)"));
		scheduler.advanceBy(10);

		expect(sent.some(({ message }) => message.content.includes("watcher completed (exit code 0)"))).toBe(true);
	});

	it("delivers a completion during a paced streak without releasing another monitor's held lines", () => {
		const { notifier, scheduler, sent } = createNotifier({
			settings: { coalesceWindowMs: 10, rateLimitMs: 1000, wakeBudget: 1 },
		});
		notifier.notifyEvent(line("A", "paced-a", "wake"));
		scheduler.advanceBy(10);
		notifier.notifyEvent(line("B", "paced-b", "held"));
		notifier.notifyEvent(summary("A", "paced-a", "completed"));
		scheduler.advanceBy(10);

		expect(sent).toHaveLength(2);
		expect(sent[1]?.message.content).toContain("Monitor event(paced-a): completed");
		expect(sent[1]?.message.content).not.toContain("held");
		scheduler.advanceBy(2000);
		expect(sent).toHaveLength(3);
		expect(sent[2]?.message.content).toContain("Monitor event(paced-b): held");
	});

	it("delivers a paced monitor completion without rearm", () => {
		const { notifier, scheduler, sent } = createNotifier({
			settings: { coalesceWindowMs: 10, rateLimitMs: 5000, wakeBudget: 1 },
		});
		notifier.notifyEvent(line("bash_wait", "wait", "still running"));
		scheduler.advanceBy(10);
		expect(sent).toHaveLength(1);

		notifier.notifyEvent(line("bash_wait", "wait", "still running"));
		scheduler.advanceBy(10);
		expect(sent).toHaveLength(1);

		notifier.notifyEvent(summary("bash_wait", "wait", "watcher completed (exit code 0)"));
		scheduler.advanceBy(10);

		expect(sent).toHaveLength(2);
		expect(sent[1]?.message.content).toContain("watcher completed (exit code 0)");
		expect(sent[1]?.options).toMatchObject({ triggerTurn: true });
	});

	it("delivers completion from a new monitor while the prior streak is paced", async () => {
		const { notifier, scheduler, sent } = createNotifier({ settings: { wakeBudget: 1 } });
		notifier.notifyEvent(line("bash_prior", "prior", "budget exhausted"));
		scheduler.advanceBy(2000);
		expect(sent).toHaveLength(1);

		const manager = new TerminalManager();
		const savedForcePipe = process.env.SENPI_PTY_FORCE_PIPE;
		process.env.SENPI_PTY_FORCE_PIPE = "1";
		try {
			let resolveSummary: (() => void) | undefined;
			const summary = new Promise<void>((resolve) => {
				resolveSummary = resolve;
			});
			const registry = new MonitorRegistry((event) => {
				notifier.notifyEvent(event);
				if (event.type === "summary") resolveSummary?.();
			});
			const ctx = {
				manager,
				monitorRegistry: registry,
				onMonitorRearmed: (id: string) => notifier.rearm(id),
				cwd: process.cwd(),
				defaultCols: 120,
				defaultRows: 40,
				getEnv: () => ({ ...process.env }),
			} satisfies TerminalToolContext;

			await createMonitorTool(ctx).execute("fresh-monitor", {
				description: "fresh completion",
				command: "printf 'done\\n'",
			});
			await summary;
			scheduler.advanceBy(2000);

			expect(sent).toHaveLength(2);
			expect(sent[1]?.message.content).toContain("Monitor event(fresh completion): done");
			expect(sent[1]?.message.content).toContain("watcher completed (exit code 0)");
			expect(sent[1]?.options).toMatchObject({ triggerTurn: true });
		} finally {
			await manager.teardown();
			if (savedForcePipe === undefined) delete process.env.SENPI_PTY_FORCE_PIPE;
			else process.env.SENPI_PTY_FORCE_PIPE = savedForcePipe;
		}
	});

	it("never injects monitor events in off, print, or json modes", () => {
		for (const options of [
			{ mode: "off" as const },
			{ ctxMode: "print" },
			{ ctxMode: "json" },
			{ hasModel: false },
		]) {
			const { notifier, scheduler, sent } = createNotifier(options);
			notifier.notifyEvent(line("bash_suppressed", "suppressed", "hidden"));
			scheduler.advanceBy(10_000);
			expect(sent).toHaveLength(0);
		}
	});
});
