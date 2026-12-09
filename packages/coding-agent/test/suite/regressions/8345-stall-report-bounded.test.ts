import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBounded, type StallSources, stallReport } from "./8345-stall-report-support.ts";

/**
 * senpi#8454 review: the stall report sits in the message of `expect(gone, ...).toBe(true)`, so it must neither throw
 * (the predecessor-exit assertion would never run) nor hang (a generic test timeout would replace it).
 */
const PS_OUTPUT = "  PID  PPID STAT ELAPSED WCHAN ARGS\n 4242     1 S  30 - senpi host\n 7 1 S 1 - unrelated\n";
const never = <T>(): Promise<T> => new Promise<T>(() => {});

async function assertPredecessorGone(gone: boolean, report: () => Promise<string>): Promise<void> {
	expect(gone, gone ? undefined : await report()).toBe(true);
}

describe("senpi#8453: the predecessor stall report", () => {
	let logDir: string;
	afterEach(async () => {
		vi.useRealTimers();
		if (logDir) await rm(logDir, { recursive: true, force: true });
	});

	async function readableLog(): Promise<StallSources> {
		logDir = await mkdtemp(join(tmpdir(), "senpi-8453-report-"));
		await writeFile(join(logDir, "host.log"), "drain started\nheld turn still running\n");
		return { run: () => never(), readdir: (dir) => readdir(dir), readFile: (path) => readFile(path, "utf8") };
	}

	it.each<[string, StallSources["run"], RegExp]>([
		[
			"an unavailable command",
			(_command, args, timeoutMs) => runBounded("senpi-8453-no-such-command", args, timeoutMs),
			/\(ps failed: .*ENOENT/,
		],
		[
			"a nonzero exit",
			(_command, _args, timeoutMs) => runBounded(process.execPath, ["-e", "process.exit(3)"], timeoutMs),
			/\(ps failed: .*code 3/,
		],
		[
			"a synchronous spawn throw",
			() => {
				throw Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" });
			},
			/\(ps failed: spawn EAGAIN; code EAGAIN\)/,
		],
		[
			"an absent stdout",
			(_command, _args, timeoutMs) => runBounded(process.execPath, ["-e", ""], timeoutMs),
			/\(ps failed: .* printed nothing\)/,
		],
	])("keeps the log and the exit assertion when ps fails with %s", async (_label, run, processText) => {
		const sources = { ...(await readableLog()), run };
		const report = () => stallReport({ pid: 4242, root: "/scratch", logDir }, sources, 10_000);

		const failure = await assertPredecessorGone(false, report).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(Error);
		const message = (failure as Error).message;
		expect(message).toMatch(processText);
		expect(message).toContain("--- host.log\ndrain started\nheld turn still running");
		expect(message).toMatch(/expected false to be true/);
	});

	it("filters the process listing to the stalled pid, its children and the scratch", async () => {
		const sources = { ...(await readableLog()), run: async () => PS_OUTPUT };
		const report = await stallReport({ pid: 4242, root: "/scratch", logDir }, sources, 10_000);
		expect(report.split("\n").slice(0, 4)).toEqual([
			"predecessor supervisor 4242 still alive",
			"--- processes",
			"  PID  PPID STAT ELAPSED WCHAN ARGS",
			" 4242     1 S  30 - senpi host",
		]);
	});

	it("settles at its budget with a stalled ps and a stalled log read, keeping what completed", async () => {
		vi.useFakeTimers();
		const names = [
			"a.log",
			"stalled.log",
			...Array.from({ length: 20 }, (_, index) => `z${String(index).padStart(2, "0")}.log`),
		];
		const sources: StallSources = {
			run: () => never(),
			readdir: async () => names,
			readFile: async (path) => (path.endsWith("stalled.log") ? never() : `tail of ${path}`),
		};
		let settled: string | undefined;
		const pending = stallReport({ pid: 4242, root: "/scratch", logDir: "/logs" }, sources, 1_000);
		void pending.then((report) => {
			settled = report;
		});

		await vi.advanceTimersByTimeAsync(999);
		expect(settled).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);

		expect(settled).toBeDefined();
		const report = settled ?? "";
		expect(report).toContain("--- processes\n(ps failed: timed out after 1000 ms)");
		expect(report).toContain("--- a.log\ntail of /logs/a.log");
		expect(report).toContain("--- stalled.log\n(read failed: timed out after 1000 ms)");
		expect(report).toContain("--- z13.log\ntail of /logs/z13.log");
		expect(report).toContain("--- 6 more logs not read: z14.log, z15.log, z16.log, z17.log, z18.log, z19.log");
		await expect(assertPredecessorGone(false, () => pending)).rejects.toThrow(/expected false to be true/);
	});

	it("settles at its budget when the log listing itself stalls", async () => {
		vi.useFakeTimers();
		const sources: StallSources = { run: async () => PS_OUTPUT, readdir: () => never(), readFile: () => never() };
		const pending = stallReport({ pid: 4242, root: "/scratch", logDir: "/logs" }, sources, 1_000);
		await vi.advanceTimersByTimeAsync(1_000);
		const report = await pending;
		expect(report).toContain(" 4242     1 S  30 - senpi host");
		expect(report).toContain("--- logs\n(listing /logs failed: timed out after 1000 ms)");
	});

	it("kills a command that outlives its timeout instead of waiting for it", async () => {
		const stalled = runBounded(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], 200);
		await expect(stalled).rejects.toMatchObject({ killed: true, signal: "SIGKILL" });
	});
});
