// senpi#4527: run under Bun. Every export cell ownership patches is read through import() and through the CJS object in
// a real kernel cell; Bun fixes a built-in's ESM namespace at its first import, so an earlier kernel import would differ.
// argv[2] picks the isolation: "default" builds the kernel the way the session manager does with default settings on
// this host (process isolation on a POSIX bun host), "worker" and "process" pin one mode.
import { currentJsIsolationHost, type JsIsolation, resolveJsIsolation } from "../../src/config/feature-settings.ts";
import { defaultCodemodeSettings } from "../../src/config/settings.ts";
import { JavaScriptKernel } from "../../src/kernels/js/context-manager.ts";

const mode = process.argv[2];
const isolation: JsIsolation =
	mode === "worker" || mode === "process"
		? mode
		: resolveJsIsolation(defaultCodemodeSettings, {}, currentJsIsolationHost());

const exports: Record<string, string[]> = {
	"node:fs/promises": ["readFile", "writeFile", "open"],
	"node:fs": ["readFile", "writeFile", "createReadStream"],
	"node:timers": ["setTimeout", "setInterval"],
	"node:timers/promises": ["setTimeout"],
	"node:net": ["createConnection", "createServer"],
	"node:worker_threads": ["Worker"],
	"node:http": ["createServer", "request"],
	"node:dgram": ["createSocket"],
};
const kernel = new JavaScriptKernel({
	cwd: process.cwd(),
	sessionId: crypto.randomUUID(),
	parallelPoolWidth: 1,
	...(isolation === "process" ? { isolation } : {}),
});
try {
	const result = await kernel.run({
		cellId: "namespace",
		timeoutMs: 10_000,
		code: `const differ = []; for (const [name, keys] of Object.entries(${JSON.stringify(exports)})) {
			const namespace = await import(name); const live = process.getBuiltinModule(name);
			for (const key of keys) if (namespace[key] !== live[key]) differ.push(name + "." + key);
		} return differ;`,
	});
	console.log(
		JSON.stringify({
			isolation,
			ok: result.ok,
			differ: result.ok ? JSON.parse(result.valueRepr ?? "null") : result.error,
		}),
	);
} finally {
	await kernel.close();
}
