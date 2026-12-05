import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { queuedAfterRulesTurnOn, refusalOutcome, sandboxOutcome } from "./fixtures/permission-runtime-refusal.ts";

const refused = (kernel: "bun" | "process") => ({
	enforcing: `enforcement_runtime_unsupported:${kernel}`,
	cellRan: false,
	unenforced: "ran",
});
const sandboxRefused = (kernel: "bun" | "process") => ({
	enforcing: `enforcement_runtime_unsupported:${kernel}`,
	executorRan: false,
});

// senpi#6574 / senpi#8174: an enforcing session never starts a JavaScript cell in a kernel that cannot enforce its
// rules: any kernel on the Bun runtime (Bun.fetch, Bun.plugin and Bun.WebView cannot be guarded) or a process-isolated
// kernel (no permission core, senpi#6433), sandbox cells included. A session with no active rules starts each as before.
describe("JS kernel enforcement runtime", () => {
	it("denies the read in worker and inline kernels on Node, and runs it with no active rules", async () => {
		for (const mode of ["worker", "inline"] as const) {
			expect(await refusalOutcome(mode)).toEqual({
				enforcing: "cell_permission_denied",
				cellRan: false,
				unenforced: "ran",
			});
		}
	});

	it("refuses a process-isolated kernel and its sandbox cells while enforcing (node)", async () => {
		expect(await refusalOutcome("process")).toEqual(refused("process"));
		expect(await sandboxOutcome("process")).toEqual(sandboxRefused("process"));
	});

	it("refuses a cell queued before the rules turned on, without a host revocation (node, process)", async () => {
		expect(await queuedAfterRulesTurnOn("process")).toEqual({
			first: "ran",
			queued: "enforcement_runtime_unsupported:process",
		});
	});

	// Bun is named whatever the isolation: on Bun no kernel enforces, so the worker kernel is not the fix.
	it("refuses Bun-runtime kernels and their sandbox cells in every isolation while enforcing (bun)", async () => {
		const driver = fileURLToPath(new URL("./fixtures/permission-runtime-refusal-driver.ts", import.meta.url));
		const child = spawn("bun", [driver], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data) => {
			stdout += String(data);
		});
		child.stderr.on("data", (data) => {
			stderr += String(data);
		});
		const code = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});
		expect(code, stderr).toBe(0);
		expect(JSON.parse(stdout.trim())).toEqual({
			worker: refused("bun"),
			inline: refused("bun"),
			process: refused("bun"),
			sandbox: { worker: sandboxRefused("bun"), process: sandboxRefused("bun") },
		});
	});
});
