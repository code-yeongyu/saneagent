// senpi#7984: a detached cell is a background job of the turn it detached in, so `interrupt { background: "stop" }` on
// that turn stops and names it, although the turn's own abort ends the cell as well.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DetachedCellRunJob } from "../src/tool/detached-cell-contract.ts";
import { EvalDetachedCellManager, type EvalDetachedCellNotification } from "../src/tool/detached-cell-manager.ts";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import { FakeKernel, FakeManager, fakeExtensionContext } from "./eval/fakes.ts";

interface RecordedJob {
	readonly job: DetachedCellRunJob;
	released: boolean;
}

afterEach(() => {
	vi.useRealTimers();
});

async function detachedCell(cellId: string) {
	vi.useFakeTimers();
	const notices: EvalDetachedCellNotification[] = [];
	const jobs: RecordedJob[] = [];
	const manager = new EvalDetachedCellManager({
		notifier: { notify: (cells) => notices.push(...cells) },
		registerRunJob: (job) => {
			const recorded: RecordedJob = { job, released: false };
			jobs.push(recorded);
			return () => {
				recorded.released = true;
			};
		},
	});
	const kernel = new FakeKernel([]);
	const tool = createEvalTool({
		enabledLanguages: { js: true, py: false, rb: false, jl: false },
		kernelManager: new FakeManager([["js", kernel]]),
		cellTimeoutSeconds: 1,
		executeTool: vi.fn(),
		cellManager: manager,
	});
	const started = kernel.deferNextRun();
	const execution = tool.execute(
		cellId,
		{ language: "js", code: "await forever", summary: "watch the page", on_timeout: "detach" },
		undefined,
		undefined,
		{ ...fakeExtensionContext(), mode: "tui" as const },
	);
	await started;
	expect(jobs).toEqual([]);
	await vi.advanceTimersByTimeAsync(1_000);
	await execution;
	return { manager, kernel, notices, jobs };
}

describe("a detached cell as its turn's background job", () => {
	it("is recorded when it detaches, and its job's stop ends it without waking the session", async () => {
		const { manager, kernel, notices, jobs } = await detachedCell("turn-job");
		expect(jobs.map(({ job }) => ({ kind: job.kind, id: job.id, description: job.description }))).toEqual([
			{ kind: "eval_cell", id: "turn-job", description: "watch the page" },
		]);

		await jobs[0]?.job.stop();
		await manager.flushNotifications();

		expect(kernel.interrupts).toHaveLength(1);
		expect(manager.peek("turn-job").state).toBe("cancelled");
		expect(notices).toMatchObject([{ cellId: "turn-job", nextTurn: true }]);
		expect(jobs[0]?.released).toBe(true);
	});

	it("is released once the cell ended on its own, so no later stop names it", async () => {
		const { manager, kernel, jobs } = await detachedCell("ends-itself");
		expect(jobs[0]?.released).toBe(false);

		kernel.completeDeferredRun({ type: "result", cellId: "ends-itself", ok: true, valueRepr: "1", durationMs: 1 });
		await manager.waitForTerminal("ends-itself");

		expect(jobs[0]?.released).toBe(true);
		expect(kernel.interrupts).toEqual([]);
	});
});
