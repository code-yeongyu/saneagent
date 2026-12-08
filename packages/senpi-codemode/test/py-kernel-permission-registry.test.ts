// senpi#4507: every enforced decision compares the interpreter's whole module registry with the one the import
// machinery built. A cell holding the real `sys.modules` (through a base descriptor, past the guarded views) that adds,
// replaces or removes an entry is refused with a typed tamper error, while the imports the engine itself performs after
// install (a first spawn, a fresh module, an import a C function makes) are admitted.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBridgeServer } from "../src/bridge/http-server.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";

const python = await createInterpreterDetector().detect("py");
const rule = { permission: "read", pattern: "subject", layer: "user" };
const RAW = "import sys, types\nraw = types.ModuleType.__getattribute__(sys, 'modules')\n";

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

/** A fresh enforcing kernel that allows every operation, so only the registry check can refuse one. */
async function enforcingKernel(state = { active: true }) {
	if (!python.ok || bridge === undefined) throw new Error("Python and the bridge are required");
	const cwd = await mkdtemp(join(tmpdir(), "py-registry-"));
	await writeFile(join(cwd, "other"), "other");
	// A module whose top-level code performs a checked operation while its own import is still in flight.
	await writeFile(join(cwd, "reads_on_import.py"), "with open('other') as f:\n    TEXT = f.read()\n");
	await mkdir(join(cwd, "fresh_package"));
	await writeFile(join(cwd, "fresh_package", "__init__.py"), "");
	await writeFile(join(cwd, "fresh_package", "child.py"), "VALUE = 7\n");
	const kernel = await PythonKernel.start({
		interpreterPath: python.path,
		sessionId: crypto.randomUUID(),
		cwd,
		connection: { port: bridge.port, token: bridge.token },
		memory: { gcWatermarkBytes: 0, noticeBytes: 0, ceilingBytes: 0 },
		permissions: {
			state: () => ({ epoch: 1, active: state.active, rules: state.active ? [rule] : [] }),
			decide: () => ({ action: "pass" }),
		},
	});
	return {
		run: (code: string) => kernel.run({ cellId: crypto.randomUUID(), code, timeoutMs: 15_000 }),
		close: async () => {
			await kernel.close();
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

const CHECKED = "\nopen('other').read()";
const tampered = (kind: string, key: string) => ({
	ok: false,
	error: {
		code: "cell_permission_denied",
		name: "ImportRegistryTamperError",
		message: expect.stringContaining(`import registry tampered: ${kind} '${key}'`),
	},
});

describe("Python permission core: the whole import registry is checked (senpi#4507)", () => {
	it.each([
		["added", "senpi_injected", "raw['senpi_injected'] = types.ModuleType('senpi_injected')"],
		[
			"added",
			"senpi_laundered",
			"raw['senpi_laundered'] = types.ModuleType('senpi_laundered')\n" +
				"import importlib._bootstrap as machinery\nmachinery._find_and_load('senpi_laundered', __import__)",
		],
		["replaced", "json", "raw['json'] = types.ModuleType('json')"],
		["removed", "json", "del raw['json']"],
	])(
		"an entry %s through the real registry (%s) refuses the next decision and every later one",
		async (kind, key, code) => {
			const h = await enforcingKernel();
			try {
				expect(await h.run(RAW + code + CHECKED)).toMatchObject(tampered(kind, key));
				expect(await h.run("open('other').read()")).toMatchObject(tampered(kind, key));
			} finally {
				await h.close();
			}
		},
	);

	it("changes made while nothing is enforced are the session's own; a later enforced cell still catches its own", async () => {
		const state = { active: false };
		const h = await enforcingKernel(state);
		try {
			expect(
				await h.run("import sys\nsys.modules['senpi_alias'] = sys.modules['json']\ndel sys.modules['json']"),
			).toMatchObject({ ok: true });
			state.active = true;
			expect(await h.run("open('other').read()")).toMatchObject({ ok: true, valueRepr: "'other'" });
			expect(await h.run(RAW + "raw['senpi_injected'] = object()" + CHECKED)).toMatchObject(
				tampered("added", "senpi_injected"),
			);
		} finally {
			await h.close();
		}
	});

	it("the engine's own first-use imports after install are admitted: spawns, fresh modules, C-level imports", async () => {
		const h = await enforcingKernel();
		try {
			const first = await h.run(
				[
					"import os, pty, subprocess, sys, time",
					"assert not {'colorsys', 'reads_on_import', '_strptime'} & set(sys.modules)",
					"sys.path.insert(0, os.getcwd())",
					"subprocess.run(['/bin/sh', '-c', 'true'], check=True)",
					"os.waitpid(os.posix_spawn('/bin/sh', ['/bin/sh', '-c', 'true'], os.environ), 0)",
					"os.spawnv(os.P_WAIT, '/bin/sh', ['/bin/sh', '-c', 'true'])",
					"pty.spawn(['/bin/sh', '-c', 'true'])",
					"import colorsys",
					// time.strptime imports _strptime from C (PyImport_ImportModule), not from a Python frame.
					"time.strptime('2026', '%Y')",
					"import reads_on_import",
					"from fresh_package import child",
					"try:\n    import senpi_no_such_module\nexcept ModuleNotFoundError:\n    pass",
					"(reads_on_import.TEXT, child.VALUE, open('other').read())",
				].join("\n"),
			);
			expect(first, JSON.stringify(first)).toMatchObject({ ok: true, valueRepr: "('other', 7, 'other')" });
			expect(await h.run("open('other').read()")).toMatchObject({ ok: true, valueRepr: "'other'" });
		} finally {
			await h.close();
		}
	});
});
