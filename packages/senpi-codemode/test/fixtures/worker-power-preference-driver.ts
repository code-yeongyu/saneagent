import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { JavaScriptKernel } from "../../src/kernels/js/context-manager.ts";

const mode = process.argv[2];
const probe = new URL("./worker-power-preference.mjs", import.meta.url).href;
const root = await mkdtemp(join(tmpdir(), "worker-power-preference-"));
const kernel = new JavaScriptKernel({
	sessionId: crypto.randomUUID(),
	cwd: root,
	parallelPoolWidth: 2,
	...(mode === "inline" ? { workerEntryUrl: pathToFileURL(join(root, "absent.js")) } : {}),
	permissions: {
		state: () => ({ epoch: 1, active: false, rules: [] }),
		decide: () => ({ action: "pass" as const }),
	},
});
try {
	const result = await kernel.run({
		cellId: crypto.randomUUID(),
		code: `const w = new Worker(${JSON.stringify(probe)}, { env: {} });
			try {
				return await new Promise((resolve, reject) => { w.onmessage = (e) => resolve(e.data); w.onerror = (e) => reject(Error(e.message)); });
			} finally { w.terminate(); }`,
		timeoutMs: 8_000,
	});
	process.stdout.write(
		`${JSON.stringify(result.ok ? { ok: true, value: result.valueRepr } : { ok: false, error: result.error })}\n`,
	);
} finally {
	await kernel.close();
	await rm(root, { recursive: true, force: true });
}
