import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// The default a POSIX bun host resolves with no setting (feature-settings.ts defaultJsIsolation). The "default" row
// asserts it, so a changed default fails here and this contract is re-examined instead of silently covering one mode.
const posixBunDefault = process.platform === "win32" ? "worker" : "process";

// senpi#4527: under Bun, a cell's import() of a patched built-in sees the owned export, as require does, in both
// isolation modes: process isolation loads process-entry.js and process-control-channel.js before cell ownership
// patches Worker, worker isolation loads the worker modules instead.
it.each([
	["default", posixBunDefault],
	["worker", "worker"],
	["process", "process"],
] as const)(
	"hands a Bun cell the owned export through import(), the same as through the CJS object (%s isolation)",
	async (mode, isolation) => {
		const driver = fileURLToPath(new URL("./fixtures/builtin-namespace-driver.ts", import.meta.url));
		const child = spawn("bun", [driver, mode], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data) => {
			stdout += String(data);
		});
		child.stderr.on("data", (data) => {
			stderr += String(data);
		});
		const exited = new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});
		// Inside the default test timeout, so a hung driver fails this test instead of masking it.
		const timer = setTimeout(() => child.kill(), 25_000);
		try {
			expect(await exited, `${stdout}\n${stderr}`).toBe(0);
			expect(JSON.parse(stdout.trim())).toEqual({ isolation, ok: true, differ: [] });
		} finally {
			clearTimeout(timer);
			child.kill();
		}
	},
);
