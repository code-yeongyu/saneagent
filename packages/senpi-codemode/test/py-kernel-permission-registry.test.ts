// senpi#4507: every enforced decision compares the interpreter's whole module registry with the one the import
// machinery built. A cell holding the real `sys.modules` (through a base descriptor, past the guarded views) that adds,
// replaces or removes an entry is refused with a typed tamper error, while the imports the engine itself performs after
// install (a first spawn, a fresh module, an import a C function makes) are admitted.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CHECKED,
	RAW,
	type RegistryBridge,
	enforcingKernel as kernelOn,
	startRegistryBridge,
	tampered,
} from "./py-kernel/registry-kernel.ts";

let bridge: RegistryBridge | undefined;
beforeAll(async () => {
	bridge = await startRegistryBridge();
});
afterAll(async () => {
	await bridge?.close();
});
const enforcingKernel = (state?: { active: boolean }) => kernelOn(bridge, state);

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
