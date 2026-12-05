import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalBashOperations } from "../../../src/core/tools/bash.ts";
import { defaultToolMachine, type ToolMachine } from "../../../src/core/tools/machine.ts";
import { commandForShell, mapWindowsNulRedirects } from "../../../src/core/tools/windows-nul-redirect.ts";
import { getShellConfig } from "../../../src/utils/shell.ts";

// senpi#3765: Git Bash runs the bash tool on Windows and creates a literal `nul` file for a cmd.exe-style
// `2>nul`, which git cannot index. Platform contract: on win32 such redirects reach /dev/null when a POSIX
// shell runs them, and cmd.exe or PowerShell keep `nul`.
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const dirs: string[] = [];

afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function machineOn(os: string): { machine: ToolMachine; commands: string[] } {
	const commands: string[] = [];
	const machine = {
		ops: {
			info: { host: () => ({ os }) },
			process: {
				exec: async (request: { command: string }) => {
					commands.push(request.command);
					return { exitCode: 0, timedOut: false };
				},
			},
		},
		context: () => ({}),
	} as unknown as ToolMachine;
	return { machine, commands };
}

/** This machine's real processes, reporting itself as Windows, so the real bash runs the mapped command. */
function localMachineReportingWindows(): ToolMachine {
	const local = defaultToolMachine();
	const ops = local.ops;
	return { ...local, ops: { ...ops, info: { ...ops.info, host: () => ({ ...ops.info.host(), os: "win32" }) } } };
}

describe("bash tool on Windows with a redirect to nul (#3765)", () => {
	it("leaves no nul file in the working directory", async () => {
		// given
		const cwd = mkdtempSync(join(tmpdir(), "senpi-3765-"));
		dirs.push(cwd);
		const operations = createLocalBashOperations({
			shellPath: getShellConfig().shell,
			machine: localMachineReportingWindows(),
		});
		let output = "";

		// when
		const result = await operations.exec("echo kept 2>nul; ls missing-path >NUL 2>&1; echo tail >>nul", cwd, {
			onData: (chunk) => {
				output += chunk.toString();
			},
		});

		// then
		expect(result.exitCode).toBe(0);
		expect(output).toContain("kept");
		expect(existsSync(join(cwd, "nul")) || existsSync(join(cwd, "NUL"))).toBe(false);
		expect(readdirSync(cwd)).toEqual([]);
	});

	it("decides by the platform of the machine that runs the command, not this one", async () => {
		// given
		const shellPath = getShellConfig().shell;
		const windowsDevice = machineOn("win32");
		const linuxDevice = machineOn("linux");

		// when
		await createLocalBashOperations({ shellPath, machine: windowsDevice.machine }).exec("cmd 2>nul", process.cwd(), {
			onData: () => {},
		});
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		await createLocalBashOperations({ shellPath, machine: linuxDevice.machine }).exec("cmd 2>nul", process.cwd(), {
			onData: () => {},
		});

		// then
		expect(windowsDevice.commands).toEqual(["cmd 2>/dev/null"]);
		expect(linuxDevice.commands).toEqual(["cmd 2>nul"]);
	});
});

describe("commandForShell", () => {
	it.each([
		["win32", "bash", "cmd 2>/dev/null"],
		["win32", "sh", "cmd 2>/dev/null"],
		["win32", "cmd", "cmd 2>nul"],
		["win32", "powershell", "cmd 2>nul"],
		["linux", "bash", "cmd 2>nul"],
	] as const)("on %s with %s runs %j", (os, kind, expected) => {
		expect(
			commandForShell(
				"cmd 2>nul",
				() => os,
				() => ({ kind }),
			),
		).toBe(expected);
	});
});

describe("mapWindowsNulRedirects", () => {
	it.each([
		["cmd 2>nul", "cmd 2>/dev/null"],
		["cmd >nul 2>&1", "cmd >/dev/null 2>&1"],
		["cmd > NUL", "cmd > /dev/null"],
		["cmd &>nul", "cmd &>/dev/null"],
		["cmd >>nul; next", "cmd >>/dev/null; next"],
		["cmd >|nul", "cmd >|/dev/null"],
		["cmd 2>&1 >nul|tee x", "cmd 2>&1 >/dev/null|tee x"],
		["echo $(pwd) 2>nul", "echo $(pwd) 2>/dev/null"],
		["echo hi;# note\ncmd 2>nul", "echo hi;# note\ncmd 2>/dev/null"],
	])("rewrites %j", (command, expected) => {
		expect(mapWindowsNulRedirects(command)).toBe(expected);
	});

	it.each([
		"echo '2>nul'",
		'echo "a >nul b"',
		"cmd >nullable",
		"cmd >nul.txt",
		"cmd <nul",
		"cmd 2>&1",
		"echo nul",
		"cmd # 2>nul",
		"cat <<EOF\n2>nul\nEOF",
		"echo $'foo\\' >nul '",
		"echo $'a\\'b' 'literal >nul x'",
		'echo "$(echo "a" && echo "b >nul c")"',
		'echo "`echo "b >nul c"`"',
		"echo hi;# >nul",
		"echo hi&# >nul",
		"echo hi|# >nul",
		"(# >nul\n)",
		"echo hi;# don't\necho 'keep >nul x'",
		"(true)# don't\necho 'x >nul y'",
		"case $x in a)# don't\necho 'x >nul y'",
		"echo $[ 1 > nul ]",
		'[[ "$x" > nul ]]',
		"(( a > nul ))",
		"(( a >> nul ))",
		`echo \${x:-foo>nul bar}`,
	])("leaves %j unchanged", (command) => {
		expect(mapWindowsNulRedirects(command)).toBe(command);
	});
});
