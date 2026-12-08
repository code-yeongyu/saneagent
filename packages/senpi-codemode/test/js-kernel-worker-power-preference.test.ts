import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const driver = fileURLToPath(new URL("./fixtures/worker-power-preference-driver.ts", import.meta.url));

it.each(["worker", "inline"])(
	"a Bun %s kernel keeps the host's SENPI_KEEP_POWER_THROTTLING=1 in a cell Worker started with a custom env",
	async (mode) => {
		const child = spawn("bun", [driver, mode], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, SENPI_KEEP_POWER_THROTTLING: "1" },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data) => {
			stdout += data;
		});
		child.stderr.on("data", (data) => {
			stderr += data;
		});
		const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
		expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
		expect(JSON.parse(stdout)).toEqual({
			ok: true,
			value: JSON.stringify({ status: "skipped", reason: "opted-out" }),
		});
	},
	30_000,
);
