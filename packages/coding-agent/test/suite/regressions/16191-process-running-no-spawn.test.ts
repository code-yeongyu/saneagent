import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processIsRunning } from "../../../src/utils/process-identity.ts";

afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

// code-yeongyu/oh-my-openagent#16191: a `ps` child on the engine's main thread froze the event loop when its spawn
// stalled. Where the kernel answers in-process (/proc on Linux), the liveness check must start no process.
describe.runIf(process.platform === "linux")("processIsRunning without a ps child", () => {
	it("answers a live pid and an exited one without starting a process", async () => {
		const execFileSync = vi.spyOn(childProcess, "execFileSync");
		syncBuiltinESMExports();
		const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
		await once(child, "exit", { signal: AbortSignal.timeout(10_000) });
		expect(processIsRunning(process.pid)).toBe(true);
		expect(processIsRunning(child.pid ?? -1)).toBe(false);
		expect(execFileSync).not.toHaveBeenCalled();
	});
});
