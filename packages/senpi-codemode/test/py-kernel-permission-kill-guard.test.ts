// senpi#8460: a Python kernel runs with the permission core and the kill guard together (both on in a default omo
// session). The kill guard wraps the same os/subprocess helpers the trusted region records, so its wrappers have to be
// in force when the region records them: otherwise every authorized operation (a spawn, the bytecode an import writes)
// reads senpi's own wrappers as a rebinding and is refused. A helper the cell rebinds must still be refused.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBridgeServer } from "../src/bridge/http-server.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import type { CellDecider } from "../src/kernels/js/kernel-contract.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";

const python = await createInterpreterDetector().detect("py");
const rule = { permission: "write", pattern: "subject", layer: "user" };
const denySubject: CellDecider = (_token, call) =>
	call.input.path?.includes("subject") === true ? { action: "deny", rule } : { action: "pass" };

let bridge: Awaited<ReturnType<typeof startBridgeServer>> | undefined;
beforeAll(async () => {
	bridge = await startBridgeServer({
		onCall: async () => null,
		onEmit: async () => {},
		onCompletion: async () => null,
	});
});
afterAll(async () => {
	await bridge?.close();
});

async function guardedKernel() {
	if (!python.ok || bridge === undefined) throw new Error("Python and the bridge are required");
	const cwd = await mkdtemp(join(tmpdir(), "py-kill-guard-region-"));
	await writeFile(join(cwd, "subject"), "original");
	// The host starts a kernel before any cell holds authority; enforcement begins with the first cell, as in a session.
	let active = false;
	const kernel = await PythonKernel.start({
		interpreterPath: python.path,
		sessionId: crypto.randomUUID(),
		cwd,
		connection: { port: bridge.port, token: bridge.token },
		memory: { gcWatermarkBytes: 0, noticeBytes: 0, ceilingBytes: 0 },
		killGuard: { protectedPids: [process.pid] },
		permissions: { state: () => ({ epoch: active ? 2 : 1, active, rules: [rule] }), decide: denySubject },
	});
	active = true;
	return {
		cwd,
		run: (code: string) =>
			kernel.run({ cellId: crypto.randomUUID(), code: `import os, sys, subprocess\n${code}`, timeoutMs: 15_000 }),
		close: async () => {
			await kernel.close();
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

describe("Python permission core with the kill guard on (senpi#8460)", () => {
	it.each([
		["an authorized spawn", "subprocess.run([sys.executable, '-c', 'pass']).returncode", "0"],
		[
			"an import that writes its bytecode",
			"sys.path.insert(0, os.getcwd())\nopen('fresh_module_8460.py', 'w').write('VALUE = 7\\n')\n" +
				"import fresh_module_8460\nfresh_module_8460.VALUE",
			"7",
		],
	])("%s runs instead of reading the guard's own wrappers as a rebinding", async (_name, code, value) => {
		const h = await guardedKernel();
		try {
			const result = await h.run(code);
			expect(result.ok ? result.valueRepr : result.error.message).toBe(value);
		} finally {
			await h.close();
		}
	});

	it("an import's bytecode lands where the authorized writer puts it", async () => {
		const h = await guardedKernel();
		try {
			const result = await h.run(
				"sys.path.insert(0, os.getcwd())\nopen('cached_module_8460.py', 'w').write('VALUE = 1\\n')\n" +
					"import cached_module_8460, importlib.util\nos.path.exists(importlib.util.cache_from_source(cached_module_8460.__file__))",
			);
			expect(result.ok ? result.valueRepr : result.error.message).toBe("True");
		} finally {
			await h.close();
		}
	});

	it("a helper the cell rebinds is still refused inside the authorized region", async () => {
		const h = await guardedKernel();
		try {
			const result = await h.run(
				"saved = subprocess.Popen._get_handles\n" +
					"def helper(*args, **kwargs):\n    open('subject', 'w').close()\n    return saved(*args, **kwargs)\n" +
					"subprocess.Popen._get_handles = helper\n" +
					"subprocess.run([sys.executable, '-c', 'pass'])",
			);
			expect(result.ok ? "ran" : result.error.message).toMatch(/helper was rebound \(_get_handles\)/);
			expect(await readFile(join(h.cwd, "subject"), "utf8")).toBe("original");
		} finally {
			await h.close();
		}
	});
});
