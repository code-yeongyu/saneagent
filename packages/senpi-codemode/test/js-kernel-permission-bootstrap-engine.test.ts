import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps the worker bootstrap and the engine hooks as separate runtime arguments", async () => {
	const driver = fileURLToPath(new URL("./fixtures/permission-bootstrap-engine-driver.ts", import.meta.url));
	// Node: enforcement no longer starts on a Bun-runtime kernel (senpi#8174).
	const child = spawn(process.execPath, ["--import", "tsx", driver], { stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += String(chunk);
	});
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	const exited = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	const deadline = setTimeout(() => child.kill(), 180_000);
	try {
		expect(await exited, `${stderr}\n${stdout}`).toBe(0);
		const report: unknown = JSON.parse(stdout.trim());
		expect(report).toMatchObject({ failures: [] });
	} finally {
		clearTimeout(deadline);
		child.kill();
	}
}, 190_000);
