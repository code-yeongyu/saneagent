import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { refusalOutcome } from "./fixtures/permission-runtime-refusal.ts";

const REFUSED = { enforcing: "enforcement_runtime_unsupported", cellRan: false, unenforced: "ran" };

// senpi#6574 / senpi#8174: an enforcing session never starts a JavaScript kernel that cannot enforce its rules: a
// Bun-runtime worker or inline kernel (Bun.fetch, Bun.plugin and Bun.WebView cannot be guarded) or a process-isolated
// kernel (no permission core). A session with no active rules starts each of them as before.
describe("JS kernel enforcement runtime", () => {
	it("enforces in worker and inline kernels on Node", async () => {
		for (const mode of ["worker", "inline"] as const) {
			expect(await refusalOutcome(mode)).toEqual({ enforcing: "ran", cellRan: true, unenforced: "ran" });
		}
	});

	it("refuses a process-isolated kernel while enforcing (node)", async () => {
		expect(await refusalOutcome("process")).toEqual(REFUSED);
	});

	it("refuses Bun-runtime kernels while enforcing, so the real Bun object is never reached (bun)", async () => {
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
		expect(JSON.parse(stdout.trim())).toEqual({ worker: REFUSED, inline: REFUSED, process: REFUSED });
	});
});
