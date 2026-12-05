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
 * Shell environment for every kernel child, or an empty record when the inherited one is already right.
 * Carries the bundled `bun` directory the bash tool's PATH has (omo#9362). On win32 it also names the bash the
 * bash tool runs (`KERNEL_BASH_ENV`) and puts that bash's Git `bin` directory first on PATH.
 */
export function kernelShellEnv(options: KernelPathEnvOptions = {}): Record<string, string> {
	const base = options.env ?? process.env;
	const withBun = (options.withBundledBun ?? withBundledBunCommands)(base);
	const isFile = options.isFile ?? existsSync;
	const bash =
		(options.platform ?? process.platform) === "win32"
			? resolveKernelBash(options.readShellPath?.(), base, isFile)
			: undefined;
	const env = withGitBashFirst(withBun, bash, isFile);
	const pathKey = pathKeyOf(env);
	const value = env[pathKey];
	return {
		...(env === base || value === undefined ? {} : { [pathKey]: value }),
		...(bash === undefined ? {} : { [KERNEL_BASH_ENV]: bash }),
	};
}

// The bash tool's win32 order (`getShellConfig`): the `shellPath` setting, then `SENPI_GIT_BASH_PATH`, then the Git for
// Windows install, then bash.exe on PATH. Its last step runs `where bash.exe` synchronously for up to 5 s, and the
// WSL launcher it usually finds first is no use here (senpi#3990), so the kernel scans PATH itself and skips the
// launcher. A configured path that is missing names nothing; the bash tool reports it.
function resolveKernelBash(
	shellPath: string | undefined,
	env: NodeJS.ProcessEnv,
	isFile: (path: string) => boolean,
): string | undefined {
	const usable = (candidate: string) => !isWslLauncher(candidate) && isFile(candidate);
	const configured = shellPath || env.SENPI_GIT_BASH_PATH;
	if (configured) return usable(configured) && isBashLike(configured) ? configured : undefined;
	const installs = [env.ProgramFiles, env["ProgramFiles(x86)"]].flatMap((dir) =>
		dir ? [inDir(inDir(inDir(dir, "Git"), "bin"), "bash.exe")] : [],
	);
	return [...installs, ...pathEntries(env).map((dir) => inDir(dir, "bash.exe"))].find(usable);
}

// A bare `bash` in a cell resolves through the kernel's PATH, where a default Git for Windows install
// lists only Git\cmd, so System32\bash.exe (the WSL launcher) won and booted WSL (omo#10894). The kernel
// gets the directory of the bash the bash tool runs, so `bash` and `sh` resolve to Git Bash first. Only a
// Git-style `bin` directory qualifies: a usr\bin with coreutils would shadow System32's find/sort/timeout
// for every kernel child, so any other bash leaves PATH alone.
function withGitBashFirst(
	env: NodeJS.ProcessEnv,
	bash: string | undefined,
	isFile: (path: string) => boolean,
): NodeJS.ProcessEnv {
	if (bash === undefined) return env;
	const dir = win32.dirname(bash);
	if (!isGitBashBinDir(dir, isFile)) return env;
	const pathKey = pathKeyOf(env);
	const rest = pathEntries(env).filter((entry) => sameDir(entry, dir) === false);
	return { ...env, [pathKey]: [dir, ...rest].join(win32.delimiter) };
}

const SHELLS = ["bash.exe", "sh.exe"] as const;
const SYSTEM32_TOOLS = ["find.exe", "sort.exe", "timeout.exe"] as const;

function isGitBashBinDir(dir: string, isFile: (path: string) => boolean): boolean {
	const file = (name: string) => isFile(inDir(dir, name));
	return SHELLS.every(file) && !SYSTEM32_TOOLS.some(file);
}

// The bash tool runs a configured cmd.exe or PowerShell as that shell; only bash-family shells take `-c` here.
function isBashLike(path: string): boolean {
	return !/(?:^|[\\/])(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(path);
}

function isWslLauncher(path: string): boolean {
	return /(?:^|\\)windows\\(?:system32|sysnative)\\bash\.exe$/i.test(path.replace(/\//g, "\\"));
}

function inDir(dir: string, name: string): string {
	return `${dir}${dir.includes("/") && !dir.includes("\\") ? "/" : "\\"}${name}`;
}

function pathEntries(env: NodeJS.ProcessEnv): string[] {
	return (env[pathKeyOf(env)] ?? "").split(win32.delimiter).filter((entry) => entry !== "");
}

function sameDir(a: string, b: string): boolean {
	const normalize = (dir: string) => win32.normalize(dir).replace(/\\+$/, "").toLowerCase();
	return normalize(a) === normalize(b);
}

function pathKeyOf(env: NodeJS.ProcessEnv): string {
	return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}
