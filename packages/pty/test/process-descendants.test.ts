import { spawn } from "node:child_process";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signalSurvivingDescendants, snapshotDescendants } from "../src/process-descendants.ts";

// senpi#7863: a re-signal of an older snapshot must never reach a pid that now names another process.
describe.skipIf(process.platform === "win32")("descendant snapshot pid identity", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("signals an older snapshot's pid only while its start instant still matches", async () => {
		const child = spawn("sh", ["-c", "exec tail -f /dev/null"], { stdio: "ignore" });
		const pid = child.pid;
		if (pid === undefined) throw new Error("child did not start");
		const exited = new Promise((resolve) => child.once("exit", resolve));
		try {
			const snapshot = await snapshotDescendants(process.pid);
			const start = snapshot?.pids.get(pid);
			expect(start).toBeDefined();
			const kill = vi.spyOn(process, "kill");

			await signalSurvivingDescendants({ pids: new Map([[pid, `${start}-reused`]]) }, "SIGKILL");
			expect(kill.mock.calls.filter(([target]) => target === pid)).toEqual([]);

			await signalSurvivingDescendants({ pids: new Map([[pid, start ?? ""]]) }, "SIGKILL");
			expect(kill.mock.calls.filter(([target]) => target === pid)).toEqual([[pid, "SIGKILL"]]);
			await exited;
		} finally {
			child.kill("SIGKILL");
		}
	});
});
