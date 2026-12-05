import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { type ExtensionContext, SettingsManager, withBundledBunCommands } from "@code-yeongyu/senpi";

export interface KernelPathEnvOptions {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	/** Reads the `shellPath` setting the bash tool uses; called only on win32, the one platform that needs it. */
	readonly readShellPath?: () => string | undefined;
	readonly isFile?: (path: string) => boolean;
	readonly withBundledBun?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}

/**
 * The `shellPath` the session's bash tool reads: this session's agent dir, and project settings only when the project
 * is trusted, so eval and bash resolve the same shell.
 */
export function sessionShellPath(
	ctx: Pick<ExtensionContext, "cwd" | "agentDir" | "isProjectTrusted">,
): string | undefined {
	return SettingsManager.create(ctx.cwd, ctx.agentDir, { projectTrusted: ctx.isProjectTrusted() }).getShellPath();
}

/** Names the bash tool's shell to the Python kernel on win32, so `%%bash` and a bare `bash`/`sh` run exactly it. */
export const KERNEL_BASH_ENV = "SENPI_KERNEL_BASH";

/**
 * Shell environment for every kernel child: the bundled `bun` directory the bash tool's PATH has (omo#9362), when the
 * inherited PATH lacks it. On win32 it also names the bash the bash tool runs (`KERNEL_BASH_ENV`, empty when there is
 * none) and puts that bash's Git `bin` directory first on PATH when it is the Git install or a configured path.
 */
export function kernelShellEnv(options: KernelPathEnvOptions = {}): Record<string, string> {
	const base = options.env ?? process.env;
	const withBun = (options.withBundledBun ?? withBundledBunCommands)(base);
	const isFile = options.isFile ?? existsSync;
	const win32Host = (options.platform ?? process.platform) === "win32";
	const bash = win32Host ? resolveKernelBash(options.readShellPath?.(), base, isFile) : undefined;
	const env = withGitBashFirst(withBun, bash, isFile);
	const pathKey = pathKeyOf(env);
	const value = env[pathKey];
	return {
		...(env === base || value === undefined ? {} : { [pathKey]: value }),
		// Always set on win32, empty when there is no bash, so a value the host inherited never reaches the kernel.
		...(win32Host ? { [KERNEL_BASH_ENV]: bash?.path ?? "" } : {}),
	};
}

interface KernelBash {
	readonly path: string;
	/** Only the Git for Windows install or a configured path may go first on PATH; a bash found on PATH never does. */
	readonly promotable: boolean;
}

// The bash tool's win32 order (`getShellConfig`): the `shellPath` setting, then `SENPI_GIT_BASH_PATH`, then the Git for
// Windows install, then bash.exe on PATH. Its last step runs `where bash.exe` synchronously for up to 5 s, and the
// WSL launcher it usually finds first is no use here (senpi#3990), so the kernel scans PATH itself and skips the
// launcher. A configured path that is missing names nothing; the bash tool reports it.
// Only absolute paths count: a relative PATH entry or configured path is the kernel's working directory, a project the
// agent works in, whose own bash.exe must never run for a bare `bash`. The install and PATH steps probe only local
// drive paths, so a UNC or device entry never makes runtime creation wait on the network.
function resolveKernelBash(
	shellPath: string | undefined,
	env: NodeJS.ProcessEnv,
	isFile: (path: string) => boolean,
): KernelBash | undefined {
	const systemRoot = env.SystemRoot ?? env.windir;
	const usable = (candidate: string) => !isWslLauncher(candidate, systemRoot) && isFile(candidate);
	const configured = shellPath || env.SENPI_GIT_BASH_PATH;
	if (configured)
		return win32.isAbsolute(configured) && isBashLike(configured) && usable(configured)
			? { path: configured, promotable: true }
			: undefined;
	const bashIn = (dirs: readonly (string | undefined)[]) =>
		dirs
			.flatMap((dir) => (dir !== undefined && isLocalDrivePath(dir) ? [win32.join(dir, "bash.exe")] : []))
			.find(usable);
	const install = bashIn(
		[env.ProgramFiles, env["ProgramFiles(x86)"]].map((dir) => dir && win32.join(dir, "Git", "bin")),
	);
	if (install !== undefined) return { path: install, promotable: true };
	const onPath = bashIn(pathEntries(env));
	return onPath === undefined ? undefined : { path: onPath, promotable: false };
}

// A bare `bash` in a cell resolves through the kernel's PATH, where a default Git for Windows install
// lists only Git\cmd, so System32\bash.exe (the WSL launcher) won and booted WSL (omo#10894). The kernel
// gets the directory of the bash the bash tool runs, so `bash` and `sh` resolve to Git Bash first. Only a
// Git-style `bin` directory qualifies: a usr\bin with coreutils would shadow System32's find/sort/timeout
// for every kernel child, so any other bash leaves PATH alone.
function withGitBashFirst(
	env: NodeJS.ProcessEnv,
	bash: KernelBash | undefined,
	isFile: (path: string) => boolean,
): NodeJS.ProcessEnv {
	if (bash?.promotable !== true) return env;
	const dir = win32.dirname(bash.path);
	if (!isGitBashBinDir(dir, isFile)) return env;
	const pathKey = pathKeyOf(env);
	const rest = pathEntries(env).filter((entry) => sameDir(entry, dir) === false);
	return { ...env, [pathKey]: [dir, ...rest].join(win32.delimiter) };
}

const SHELLS = ["bash.exe", "sh.exe"] as const;
const SYSTEM32_TOOLS = ["find.exe", "sort.exe", "timeout.exe"] as const;

function isGitBashBinDir(dir: string, isFile: (path: string) => boolean): boolean {
	const file = (name: string) => isFile(win32.join(dir, name));
	return SHELLS.every(file) && !SYSTEM32_TOOLS.some(file);
}

// The bash tool runs a configured cmd.exe or PowerShell as that shell; only bash-family shells take `-c` here.
function isBashLike(path: string): boolean {
	return !/(?:^|[\\/])(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(path);
}

// The WSL launcher is <SystemRoot>\System32\bash.exe (or Sysnative for a 32-bit process), whatever the Windows
// directory is called; C:\Windows covers an environment without SystemRoot.
function isWslLauncher(path: string, systemRoot: string | undefined): boolean {
	const file = comparable(path);
	return [systemRoot, String.raw`C:\Windows`].some(
		(root) =>
			root !== undefined &&
			["system32", "sysnative"].some((dir) => file === comparable(win32.join(root, dir, "bash.exe"))),
	);
}

// `C:\...` only: a UNC (`\\server\share`) or device (`\\?\`, `\\.\`) path may sit on the network, and a rooted or
// drive-relative path depends on the current drive or directory.
function isLocalDrivePath(path: string): boolean {
	return /^[a-z]:[\\/]/i.test(path);
}

function pathEntries(env: NodeJS.ProcessEnv): string[] {
	return (env[pathKeyOf(env)] ?? "").split(win32.delimiter).filter((entry) => entry !== "");
}

function sameDir(a: string, b: string): boolean {
	return comparable(a) === comparable(b);
}

function comparable(path: string): string {
	return win32.normalize(path).replace(/\\+$/, "").toLowerCase();
}

function pathKeyOf(env: NodeJS.ProcessEnv): string {
	return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}
