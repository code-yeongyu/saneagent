import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME } from "@code-yeongyu/senpi";
import { KERNEL_BASH_ENV, kernelShellEnv, sessionShellPath } from "../src/extension/kernel-path-env.ts";

// Bare-name lookup as libuv (Bun/Node spawn) and `where` do it on Windows: `;` PATH, first directory wins, PATHEXT `.exe`.
function windowsWhich(name: string, path: string): string | undefined {
	for (const dir of path.split(";").filter(Boolean)) {
		const candidate = join(dir, `${name}.exe`);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function fakeExe(dir: string, name: string): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${name}.exe`);
	writeFileSync(file, "");
	return file;
}

const unchangedEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => env;

describe("kernelShellEnv (omo#10894)", () => {
	let root: string;
	let system32: string;
	let gitCmd: string;
	let gitBin: string;
	let gitBash: string;
	let inheritedPath: string;

	// The default Git for Windows install lives at `<ProgramFiles>\Git\bin`; root stands in for ProgramFiles.
	const windowsEnv = (env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ Path: inheritedPath, ...env });

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "kernel-path-env-"));
		system32 = join(root, "Windows", "System32");
		gitCmd = join(root, "Git", "cmd");
		gitBin = join(root, "Git", "bin");
		fakeExe(system32, "bash");
		fakeExe(gitCmd, "git");
		gitBash = fakeExe(gitBin, "bash");
		fakeExe(gitBin, "sh");
		inheritedPath = [system32, gitCmd].join(";");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("puts the Git for Windows bin directory first on win32 so a bare bash resolves to Git Bash, not the WSL launcher", () => {
		expect(windowsWhich("bash", inheritedPath)).toBe(join(system32, "bash.exe"));

		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: root }),
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")[0]).toBe(gitBin);
		expect(windowsWhich("bash", entry.Path ?? "")).toBe(gitBash);
		expect(windowsWhich("sh", entry.Path ?? "")).toBe(join(gitBin, "sh.exe"));
		expect(entry.Path?.split(";").slice(1)).toEqual([system32, gitCmd]);
		expect(entry[KERNEL_BASH_ENV]).toBe(gitBash);
	});

	it("keeps the Git Bash directory once when PATH already lists it later", () => {
		const entry = kernelShellEnv({
			platform: "win32",
			env: { PATH: [system32, gitBin.toUpperCase(), gitCmd].join(";"), ProgramFiles: root },
			withBundledBun: unchangedEnv,
		});

		expect(entry.PATH?.split(";")).toEqual([gitBin, system32, gitCmd]);
	});

	it("leaves PATH unchanged on win32 when the only bash on PATH is the WSL launcher", () => {
		const entry = kernelShellEnv({ platform: "win32", env: windowsEnv(), withBundledBun: unchangedEnv });

		expect(entry).toEqual({});
	});

	it("never names a configured WSL launcher", () => {
		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			readShellPath: () => join(system32, "bash.exe"),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({});
	});

	// senpi#3990: the bash tool's last step runs `where bash.exe` synchronously (up to 5 s) and the WSL launcher it
	// usually finds first was then discarded; the kernel scans PATH itself and skips the launcher.
	it("finds a bash later on PATH past the WSL launcher without running where", () => {
		const usrBin = join(root, "msys64", "usr", "bin");
		const usrBash = fakeExe(usrBin, "bash");
		fakeExe(usrBin, "sh");
		fakeExe(usrBin, "find");

		const entry = kernelShellEnv({
			platform: "win32",
			env: { Path: [system32, usrBin].join(";") },
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: usrBash });
	});

	it("puts the configured shellPath's Git bin first, over SENPI_GIT_BASH_PATH and the default Git install", () => {
		const portableBin = join(root, "PortableGit", "bin");
		const portableBash = fakeExe(portableBin, "bash");
		fakeExe(portableBin, "sh");
		const overrideBash = fakeExe(join(root, "OverrideGit", "bin"), "bash");

		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: root, SENPI_GIT_BASH_PATH: overrideBash }),
			readShellPath: () => portableBash,
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")).toEqual([portableBin, system32, gitCmd]);
		expect(windowsWhich("bash", entry.Path ?? "")).toBe(portableBash);
		expect(entry[KERNEL_BASH_ENV]).toBe(portableBash);
	});

	it("puts SENPI_GIT_BASH_PATH's Git bin first, over the default Git install", () => {
		const overrideBin = join(root, "OverrideGit", "bin");
		const overrideBash = fakeExe(overrideBin, "bash");
		fakeExe(overrideBin, "sh");

		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: root, SENPI_GIT_BASH_PATH: overrideBash }),
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")).toEqual([overrideBin, system32, gitCmd]);
		expect(entry[KERNEL_BASH_ENV]).toBe(overrideBash);
	});

	it("names nothing when the configured shellPath is missing, as the bash tool refuses it", () => {
		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: root }),
			readShellPath: () => join(root, "missing", "bash.exe"),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({});
	});

	it("leaves PATH unchanged but still names the bash tool's bash when it lives in a usr\\bin with coreutils", () => {
		const usrBin = join(root, "msys64", "usr", "bin");
		const usrBash = fakeExe(usrBin, "bash");
		fakeExe(usrBin, "sh");
		fakeExe(usrBin, "find");
		fakeExe(usrBin, "sort");

		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			readShellPath: () => usrBash,
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: usrBash });
	});

	it("leaves PATH unchanged but still names the bash tool's bash when no sh.exe sits beside it", () => {
		const lone = fakeExe(join(root, "tools"), "bash");

		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			readShellPath: () => lone,
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: lone });
	});

	// senpi#3990: shellPath only matters on win32, so the settings files are never read elsewhere.
	it.each(["darwin", "linux"] as const)(
		"leaves PATH unchanged on %s and never reads the shellPath setting",
		(platform) => {
			const entry = kernelShellEnv({
				platform,
				env: { PATH: "/usr/bin:/bin", ProgramFiles: root },
				readShellPath: () => {
					throw new Error(`shellPath read on ${platform}`);
				},
				withBundledBun: unchangedEnv,
			});

			expect(entry).toEqual({});
		},
	);

	it("composes with the bundled bun PATH entry", () => {
		const bunDir = join(root, "senpi-bin");
		const entry = kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: root }),
			withBundledBun: (env) => ({ ...env, Path: [bunDir, env.Path].join(";") }),
		});

		expect(entry.Path?.split(";")).toEqual([gitBin, bunDir, system32, gitCmd]);
	});
});

describe("sessionShellPath (omo#10894)", () => {
	let root: string;
	let agentDir: string;
	let project: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "session-shell-path-"));
		agentDir = join(root, "agent");
		project = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "C:\\global\\bash.exe" }));
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ shellPath: "C:\\project\\bash.exe" }),
		);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("reads the session's agent dir and, for a trusted project, its project setting, as the bash tool does", () => {
		expect(sessionShellPath({ cwd: project, agentDir, isProjectTrusted: () => true })).toBe("C:\\project\\bash.exe");
	});

	it("ignores an untrusted project's shellPath and keeps the session's agent-dir setting", () => {
		expect(sessionShellPath({ cwd: project, agentDir, isProjectTrusted: () => false })).toBe("C:\\global\\bash.exe");
	});
});
