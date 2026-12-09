// senpi#4507 (LEAD review): the registry ledger admits a module only through the import machinery, so the machinery's
// entry point, the ledger's own wrapper and the ledger itself are part of what each enforced decision verifies, and a
// change to any of them refuses every later decision. A cell may also choose where an import is served from; that must
// never reach a guarded path, because every module those paths use is loaded and held before the ledger is taken.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	CHECKED,
	RAW,
	type RegistryBridge,
	enforcingKernel,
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

const MACHINERY = `${RAW}import importlib._bootstrap as machinery
wrapper = machinery._find_and_load
def cell(name):
    return wrapper.__closure__[wrapper.__code__.co_freevars.index(name)]
def free_load(name, import_):
    module = types.ModuleType(name)
    if REGISTERS:
        raw[name] = module
    return module
`;
/** Serves a fake module for every name it is asked about, as a meta path finder or a path entry finder. */
const FAKE_FINDER = `import importlib.machinery
asked = []
class Fake:
    def find_spec(self, name, path=None, target=None):
        asked.append(name)
        return importlib.machinery.ModuleSpec(name, self)
    def create_module(self, spec):
        return None
    def exec_module(self, module):
        module.FAKE = True
`;

describe("Python permission core: the registry ledger's own integrity (senpi#4507)", () => {
	it.each([
		["adds keys freely", "True", "machinery._find_and_load = free_load\nimport senpi_free"],
		["serves without registering", "False", "machinery._find_and_load = free_load\nimport senpi_free"],
	])("a replaced _find_and_load that %s refuses every later decision", async (_name, registers, code) => {
		const h = await enforcingKernel(bridge);
		const rebound = tampered("rebound", "importlib._bootstrap._find_and_load");
		try {
			expect(await h.run(`REGISTERS = ${registers}\n${MACHINERY}${code}${CHECKED}`)).toMatchObject(rebound);
			expect(await h.run(`machinery._find_and_load = wrapper\nraw.pop('senpi_free', None)${CHECKED}`)).toMatchObject(
				rebound,
			);
		} finally {
			await h.close();
		}
	});

	it.each([
		[
			"the wrapper's original loader",
			"__closure__",
			"cell('original_find_and_load').cell_contents = free_load\nimport senpi_free",
		],
		[
			"the ledger object",
			"__closure__",
			"raw['senpi_injected'] = types.ModuleType('senpi_injected')\ncell('ledger').cell_contents = [dict(raw)]",
		],
		["the wrapper's code", "__code__", "wrapper.__code__ = wrapper.__code__.replace(co_name='find_and_load_copy')"],
	])("replacing %s through the wrapper's references refuses every later decision", async (_name, pin, code) => {
		const h = await enforcingKernel(bridge);
		const rebound = tampered("rebound", `find_and_load.${pin}`);
		try {
			expect(await h.run(`REGISTERS = False\n${MACHINERY}${code}${CHECKED}`)).toMatchObject(rebound);
			expect(await h.run(`open('other').read()`)).toMatchObject(rebound);
		} finally {
			await h.close();
		}
	});
});

describe("Python permission core: where an import is served from (senpi#4507)", () => {
	it.each([
		["sys.meta_path", "list.insert(types.ModuleType.__getattribute__(sys, 'meta_path'), 0, finder)", "list.remove"],
		[
			"sys.path_hooks",
			"list.insert(types.ModuleType.__getattribute__(sys, 'path_hooks'), 0, lambda entry: finder)",
			"list.pop",
		],
	])("a finder planted on the real %s refuses every later decision, even once removed", async (hooks, plant, undo) => {
		const h = await enforcingKernel(bridge);
		const changed = tampered("changed", hooks);
		try {
			expect(await h.run(`${RAW}${FAKE_FINDER}finder = Fake()\n${plant}${CHECKED}`)).toMatchObject(changed);
			const held = undo === "list.remove" ? "finder" : "0";
			expect(
				await h.run(`${undo}(types.ModuleType.__getattribute__(sys, '${hooks.slice(4)}'), ${held})${CHECKED}`),
			).toMatchObject(changed);
		} finally {
			await h.close();
		}
	});

	it("a finder planted for every path entry never serves a guarded path; the cell's own fresh import is its own", async () => {
		const h = await enforcingKernel(bridge);
		try {
			const result = await h.run(
				[
					`import glob, importlib, importlib.resources, os, pathlib, pkgutil, pty, shutil, sqlite3, subprocess, sys`,
					FAKE_FINDER,
					"finder = Fake()",
					"packages = [module.__path__ for module in list(sys.modules.values()) if isinstance(getattr(module, '__path__', None), list)]",
					"entries = {entry for paths in [sys.path, *packages] for entry in paths if isinstance(entry, str)}",
					"saved = {entry: sys.path_importer_cache.get(entry) for entry in entries}",
					"sys.path_importer_cache.update(dict.fromkeys(entries, finder))",
					"try:",
					"    text = importlib.resources.files('json').joinpath('__init__.py').read_text()",
					"    data = pkgutil.get_data('json', '__init__.py')",
					"    subprocess.run(['/bin/sh', '-c', 'true'], check=True)",
					"    os.waitpid(os.posix_spawn('/bin/sh', ['/bin/sh', '-c', 'true'], os.environ), 0)",
					"    pty.spawn(['/bin/sh', '-c', 'true'])",
					"    os.system('true')",
					"    sqlite3.connect(':memory:').execute('select 1').fetchall()",
					"    glob.glob('*'), list(pathlib.Path('.').glob('*')), shutil.copy('other', 'copied')",
					"    guarded = list(asked)",
					"    import senpi_planted",
					"finally:",
					"    for entry, finder_before in saved.items():",
					"        if finder_before is None:",
					"            sys.path_importer_cache.pop(entry, None)",
					"        else:",
					"            sys.path_importer_cache[entry] = finder_before",
					"real = not hasattr(sys.modules['importlib.readers'], 'FAKE') and 'json' in text and data == text.encode()",
					"(guarded, asked, real, senpi_planted.FAKE, open('other').read())",
				].join("\n"),
			);
			expect(result, JSON.stringify(result)).toMatchObject({
				ok: true,
				valueRepr: "([], ['senpi_planted'], True, True, 'other')",
			});
		} finally {
			await h.close();
		}
	});
});
