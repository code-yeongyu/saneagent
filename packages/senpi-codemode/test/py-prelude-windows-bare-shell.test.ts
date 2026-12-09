import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { hasPython3, liveKernel, runCell } from "./py-kernel/fixtures.ts";

const execute = promisify(execFile);
const prelude = fileURLToPath(new URL("../src/kernels/py/prelude.py", import.meta.url));

// Loads the prelude as a module (its main() never runs) and drives the Windows helpers with a host-named bash.
const probe = String.raw`
import importlib.util, json, os, sys, types
spec = importlib.util.spec_from_file_location("senpi_prelude_probe", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = mod
spec.loader.exec_module(mod)
git_bash = r"C:\Program Files\Git\bin\bash.exe"
resolve = lambda name: mod._windows_bare_shell_path(name, git_bash)
class Recorder:
    def __init__(self, args, *rest, **kwargs):
        self.args = args
popen = mod._bare_shell_popen(Recorder, resolve)
os.environ["SENPI_KERNEL_BASH"] = git_bash
mod._install_windows_bare_shell_resolution()
installed = {"envRemoved": "SENPI_KERNEL_BASH" not in os.environ, "posixKeepsDefault": mod._kernel_bash}
# senpi#3990: on Windows the install replaces subprocess.Popen and asyncio's windows_utils.Popen, which only imports
# on Windows, so a stand-in module takes its place.
import asyncio, subprocess
windows_utils = types.ModuleType("asyncio.windows_utils")
windows_utils.Popen = Recorder
sys.modules["asyncio.windows_utils"] = windows_utils
asyncio.windows_utils = windows_utils
mod.os = types.SimpleNamespace(name="nt", environ=os.environ)
# senpi#3989 security read N1: the host always names the session's bash on Windows, empty when there is none.
os.environ["SENPI_KERNEL_BASH"] = ""
original_popen = subprocess.Popen
mod._install_windows_bare_shell_resolution()
unnamed = {
    "envRemoved": "SENPI_KERNEL_BASH" not in os.environ,
    "kernelBash": mod._kernel_bash,
    "popenPatched": subprocess.Popen is not original_popen,
}
os.environ["SENPI_KERNEL_BASH"] = git_bash
mod._install_windows_bare_shell_resolution()
try:
    subprocess.Popen(["bash", "-c", "exit 0"]).wait()
    spawned = "bash ran"
except FileNotFoundError as error:
    spawned = error.filename
windows = {
    "envRemoved": "SENPI_KERNEL_BASH" not in os.environ,
    "kernelBash": mod._kernel_bash,
    "subprocessSpawns": spawned,
    "asyncioArgs": windows_utils.Popen(["sh", "-c", "x"]).args,
}
mod.os = types.SimpleNamespace(name="nt")
mod._shell = lambda command, argv=None: [command, argv]
mod._kernel_bash = git_bash
magic_named = mod._magic_cell("bash", "", "echo hi")
mod._kernel_bash = None
magic_none = mod._magic_cell("bash", "", "echo hi")
print("RESULT " + json.dumps({
    "named": mod._windows_bare_shell_path("sh", git_bash),
    "noBash": mod._windows_bare_shell_path("bash", None),
    "notAShell": mod._windows_bare_shell_path("python", git_bash),
    "argv": mod._with_windows_bare_shell(["bash", "-lc", "echo hi"], resolve),
    "commandLine": mod._with_windows_bare_shell("bash -lc 'echo hi'", resolve),
    "commandLines": [
        mod._with_windows_bare_shell("bash\t-lc x", resolve),
        mod._with_windows_bare_shell('  "sh" -c x', resolve),
        mod._with_windows_bare_shell("bash", resolve),
        mod._with_windows_bare_shell('bash"x" -c y', resolve),
        mod._with_windows_bare_shell('"C:\\Tools\\bash.exe" -c x', resolve),
    ],
    "absolute": mod._with_windows_bare_shell([git_bash, "-c", "x"], resolve),
    "other": mod._with_windows_bare_shell(["git", "status"], resolve),
    "popen": [
        popen(["bash", "-c", "x"], shell=False).args,
        popen("bash -c x", shell=True).args,
        popen(["bash", "-c", "x"], executable="other.exe").args,
    ],
    "installed": installed,
    "windows": windows,
    "windowsUnnamed": unnamed,
    "magicNamed": magic_named,
    "magicNone": magic_none,
}))
`;

describe.skipIf(!(await hasPython3()))("Python prelude bare bash/sh on Windows (omo#10894)", () => {
	it("runs the host-named bash tool's bash for a bare bash/sh and %%bash, with the bash tool's -c launch", async () => {
		const { stdout } = await execute("python3", ["-c", probe, prelude], { timeout: 20_000 });
		const line = stdout.split("\n").find((entry) => entry.startsWith("RESULT "));
		if (line === undefined) throw new Error(`missing result: ${stdout}`);
		const gitBash = String.raw`C:\Program Files\Git\bin\bash.exe`;
		expect(JSON.parse(line.slice("RESULT ".length))).toEqual({
			named: gitBash,
			noBash: null,
			notAShell: null,
			argv: [gitBash, "-lc", "echo hi"],
			commandLine: `"${gitBash}" -lc 'echo hi'`,
			// senpi#3990: a tab or a quoted head is still a bare shell; a name glued to a quote or a path is not.
			commandLines: [
				`"${gitBash}"\t-lc x`,
				`"${gitBash}" -c x`,
				`"${gitBash}"`,
				'bash"x" -c y',
				String.raw`"C:\Tools\bash.exe" -c x`,
			],
			absolute: [gitBash, "-c", "x"],
			other: ["git", "status"],
			popen: [[gitBash, "-c", "x"], "bash -c x", ["bash", "-c", "x"]],
			// The name is consumed so cells and their children never see it; off Windows nothing is patched.
			installed: { envRemoved: true, posixKeepsDefault: null },
			windowsUnnamed: { envRemoved: true, kernelBash: null, popenPatched: false },
			windows: {
				envRemoved: true,
				kernelBash: gitBash,
				subprocessSpawns: gitBash,
				asyncioArgs: [gitBash, "-c", "x"],
			},
			magicNamed: ["echo hi", [gitBash, "-c", "echo hi"]],
			magicNone: ["echo hi", null],
		});
	});

	// senpi#3990: the kernel's main() runs the install, which consumes the host-named bash on every platform.
	it("a live kernel consumes the host-named bash, so neither a cell nor its child sees it", async () => {
		const kernel = await liveKernel({
			sessionEnv: { SENPI_KERNEL_BASH: String.raw`C:\Program Files\Git\bin\bash.exe` },
		});
		try {
			const seen = await runCell(
				kernel,
				[
					"import os, subprocess, sys",
					"child = subprocess.check_output([sys.executable, '-c', \"import os; print('SENPI_KERNEL_BASH' in os.environ, end='')\"])",
					"('SENPI_KERNEL_BASH' in os.environ, child.decode())",
				].join("\n"),
			);
			expect(seen).toMatchObject({ ok: true, valueRepr: "(False, 'False')" });
		} finally {
			await kernel.close();
		}
	});
});
