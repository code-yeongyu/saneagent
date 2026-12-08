#!/usr/bin/env node
import "./valid-cwd.ts";
// Then, before anything else: under Bun the OSC 7577 token leaves the startup environment by an in-place exec, which
// runs the cwd guard above again (senpi#7493).
import "./program-resume-startup.ts";
// Release a coordinated start's filler pipes while the private table is still in the environment (senpi#4602).
import "./private-fd-startup-release.ts";
// Then: capture the private descriptor table before anything can spawn (senpi#4749).
import "./private-fds.ts";
import "./windows-power-throttling-startup.ts";
import "./internal-role.ts";
import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import { existsSync, fstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { processBunRuntimeOptions, resolveBunReexec } from "./bun-runtime.ts";
import { isFifoMode } from "./utils/inherited-duplex.ts";
import { captureStdout, exitAfterOutput, printThenExit } from "./cli/print-then-exit.ts";
import { dispatchAgentDirectoryCommand } from "./cli/agent-dir-command.ts";
import { dispatchSessionOfPidCommand } from "./cli/session-of-pid-command.ts";
import { dispatchKillGuardCommand } from "./cli/kill-guard-command.ts";
import { enableStartupCompileCache } from "./compile-cache.ts";
import {
	APP_NAME,
	DISPLAY_VERSION,
	findNodePackageDir,
	getAgentDir,
	getInstallPackageDir,
	isBundledNode,
} from "./config.ts";
import { hasInheritedInspectorOption, releaseInheritedInspectorForChild } from "./inspector-policy.ts";
import { runtimeExecArgv } from "./utils/runtime-exec-argv.ts";
import { prepareRuntimeSnapshot } from "./runtime-snapshot/enter.ts";
import { handleBootstrapSelfUpdate } from "./self-update-bootstrap.ts";
import { preparePrivateFdSpawn, spawnWithPrivateFds } from "./private-fd-spawn.ts";
import { classifyInvocation } from "./cli/invocation-class.ts";
import { refuseUnusableLaunchKey } from "./cli/launch-key.ts";
import { HOST_STARTUP_EVENTS_ENV, INTERNAL_KEY_FD_ENV } from "./modes/rpc/host-identity-env.ts";
import { STARTUP_EVENT_FD } from "./modes/rpc/host-startup-wire.ts";

/**
 * The descriptors a supervised launch hands the engine survive CLI re-execution, so the process that ends up serving
 * holds them itself rather than leaving them with this launcher: the lifetime slot (the supervisor reads its EOF as
 * the host's end, senpi#7525), the presenter channel of a presenter-enabled launch, the startup pipe of a
 * coordinated start (senpi#4602), whose hand-off variable is still unread here, and the internal key descriptor the
 * supervisor named: only the engine reads the key, so the launcher forwards it unread (senpi#4839).
 */
function reexecStdio(): StdioOptions {
	const argv = process.argv.slice(2);
	const presenterAt = argv.indexOf("--mcp-presenter-fd");
	const ownerAt = argv.indexOf("--owner-fd");
	const carried = [
		((ownerAt >= 0 && argv[ownerAt + 1] === "3") || process.env.SENPI_RPC_HOST_WATCH_FD === "3") && 3,
		presenterAt >= 0 && argv[presenterAt + 1] === "4" && 4,
		Boolean(process.env[HOST_STARTUP_EVENTS_ENV]) && STARTUP_EVENT_FD,
		namedKeyDescriptor(process.env[INTERNAL_KEY_FD_ENV]),
	].filter((fd): fd is number => fd !== false && isChannelDescriptor(fd));
	if (carried.length === 0) return "inherit";
	const slots: StdioOptions = ["inherit", "inherit", "inherit"];
	for (const fd of carried) {
		while (slots.length < fd) slots.push("ignore");
		slots[fd] = fd;
	}
	return slots;
}

function namedKeyDescriptor(named: string | undefined): number | false {
	const fd = Number(named);
	return named !== undefined && Number.isInteger(fd) && fd >= 3 && fd;
}

function isChannelDescriptor(fd: number): boolean {
	try {
		const stat = fstatSync(fd);
		return stat.isSocket() || isFifoMode(stat.mode);
	} catch {
		return false;
	}
}

// Upstream's `cli/setup.ts` helper is deliberately not used here: this launcher only decides the
// runtime and process structure, and `cli-main.ts` performs the equivalent process/title/env/http
// setup for both entry paths (Node launcher and the Bun binary).

/**
 * Hand a Bun-installed CLI to Bun before anything else runs.
 *
 * `bun install -g` links this script into `~/.bun/bin`, but the shebang still starts it on Node,
 * so a user who chose Bun silently gets the Node runtime. Re-exec through the Bun binary when the
 * script really lives in Bun's global tree (or `SENPI_RUNTIME=bun` asks for it). This runs before
 * `enableStartupCompileCache()` on purpose: a re-exec must not pay for Node's compile-cache setup.
 * Node `execArgv` is deliberately dropped — those flags belong to the Node process, not to Bun.
 */
function reexecUnderBunIfNeeded(): boolean {
	const options = processBunRuntimeOptions(existsSync, realpathSync);
	let scriptRealPath = process.argv[1] ?? fileURLToPath(import.meta.url);
	try {
		// `~/.bun/bin/<name>` is a symlink into the global tree, so the link target is what has
		// to be classified and re-executed. A path that cannot be resolved is simply used as-is;
		// runtime selection must never be the reason startup fails.
		scriptRealPath = realpathSync(scriptRealPath);
	} catch {}
	const decision = resolveBunReexec({
		scriptRealPath,
		versions: process.versions,
		hasInheritedInspectorOption: hasInheritedInspectorOption(),
		options,
	});
	if (decision.action === "stay") {
		return false;
	}
	const transfer = preparePrivateFdSpawn({
		stdio: reexecStdio(),
		windowsHide: true,
	});
	const result = (() => {
		try {
			return spawnSync(decision.bunPath, [scriptRealPath, ...process.argv.slice(2)], transfer.options);
		} finally {
			transfer.close();
		}
	})();
	if (result.signal) {
		process.kill(process.pid, result.signal);
		return true;
	}
	process.exitCode = result.status ?? 1;
	return true;
}

// The kill guard's runtime shims ask this executable to judge a signal (senpi#5349). Hidden and never in help; it
// loads only the judge, so it answers before any runtime re-exec or engine import.
await dispatchKillGuardCommand(process.argv.slice(2));

if (classifyInvocation(process.argv.slice(2)) === "reads_table") refuseUnusableLaunchKey();

if (reexecUnderBunIfNeeded()) {
	process.exit();
}

const args = process.argv.slice(2);
await dispatchAgentDirectoryCommand(args);
await dispatchSessionOfPidCommand(args);

// Must run before cli-main is loaded, by either path: it caches the engine graph this process
// imports on the fast path below, and it publishes NODE_COMPILE_CACHE so a spawned cli-main child
// inherits this process's cache directory instead of resolving and re-filling its own.
await enableStartupCompileCache();

process.title = APP_NAME;
process.env.PI_CODING_AGENT = "true";
process.env.AI_AGENT = APP_NAME;
process.emitWarning = (() => {}) as typeof process.emitWarning;

const PACKAGE_COMMANDS = new Set(["install", "remove", "uninstall", "update", "list", "config"]);

function isRootCommand(args: readonly string[]): boolean {
	const firstArg = args[0];
	return firstArg === undefined || !PACKAGE_COMMANDS.has(firstArg);
}

function isPackageManagerInstall(packageDir: string): boolean {
	return packageDir.replace(/\\/g, "/").includes("/node_modules/@code-yeongyu/senpi");
}

function isMissingBundledWorkspaceDependencies(packageDir: string): boolean {
	if (!isPackageManagerInstall(packageDir)) {
		return false;
	}
	const bundledPackages = ["pi-agent-core", "pi-ai", "pi-tui"];
	return bundledPackages.some((name) => {
		return !existsSync(join(packageDir, "node_modules", "@earendil-works", name, "dist", "index.js"));
	});
}

/** Marks the child a bundled entry spawned for its exec arguments, so it never spawns again. */
const ISOLATED_CHILD_ENV = "SENPI_CLI_ISOLATED_CHILD";

/**
 * Decide whether the agent needs its own process.
 *
 * Two things justify the extra Node process, and only two. An inherited Inspector option means a
 * debugger socket has to be released here and re-opened over there, which a same-process load
 * cannot do. Custom exec arguments (`--max-old-space-size`, a loader `--import`, ...) were chosen
 * for the process that runs the agent, and they are only applied at process start, so they must be
 * replayed onto a fresh one. Brand scrubbing does NOT justify it: `cli-main` calls
 * `scrubBrandFromEnvironment()` itself, so loading it here scrubs this process's environment before
 * anything the agent spawns can inherit it.
 */
function requiresIsolatedProcess(): boolean {
	// The bundled entry re-executes itself rather than a sibling, so the child would otherwise see the
	// same exec arguments and spawn again forever. The marker is read before anything else runs.
	if (process.env[ISOLATED_CHILD_ENV] === "1") return false;
	// Decide on the sanitized argv (senpi#2952): the caller's entry mode (-e/-p/-i and friends) is
	// not a runtime option, so an eval caller alone must not force an isolated re-launch.
	return runtimeExecArgv().length > 0 || hasInheritedInspectorOption();
}

async function spawnFullCli(): Promise<number> {
	const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
	// The bundle inlines `cli-main`, so no sibling module exists next to it: resolving one produced
	// `Module not found .../dist/bundle/cli-main.js` for every launch carrying exec arguments. The
	// bundled entry therefore replays the arguments onto a copy of itself, marked so the child loads
	// the agent in process. An unbundled install keeps spawning its sibling exactly as before.
	const fullCliPath = isBundledNode
		? fileURLToPath(import.meta.url)
		: fileURLToPath(new URL(`./cli-main${extension}`, import.meta.url));
	releaseInheritedInspectorForChild();
	// The child carries the caller's runtime options but never its entry mode (senpi#2952): forwarding
	// raw execArgv replayed a `node -e` caller in the child. Both entries get the isolation marker so
	// a re-entered cli.ts loads the agent in process instead of spawning again.
	const childEnvironment = { ...process.env, [ISOLATED_CHILD_ENV]: "1" };
	return await new Promise<number>((resolve, reject) => {
		const child = spawnWithPrivateFds(spawn, process.execPath, [...runtimeExecArgv(), fullCliPath, ...args], {
			env: childEnvironment,
			stdio: reexecStdio(),
		});
		child.on("error", (error) => {
			reject(error);
		});
		child.on("close", (code, signal) => {
			if (signal) {
				process.kill(process.pid, signal);
				resolve(1);
				return;
			}
			resolve(code ?? 1);
		});
	});
}

if (isRootCommand(args) && (args.includes("--version") || args.includes("-v"))) {
	await printThenExit(() => console.log(DISPLAY_VERSION));
}

// Help is static text plus the flags extensions registered, so a launch that already knows those
// flags must not import the engine graph to print them. The import stays dynamic for the same
// reason `cli-main` is: a static one would evaluate that graph before this answer.
if (isRootCommand(args) && args.some((arg) => arg === "--help" || arg === "-h")) {
	const { tryPrintHelpWithoutEngine } = await import("./cli/help-fast-path.ts");
	const help = await captureStdout(() => tryPrintHelpWithoutEngine(args));
	if (help.result) {
		await exitAfterOutput(help.output);
	}
	process.stdout.write(help.output);
}

if (isMissingBundledWorkspaceDependencies(getInstallPackageDir())) {
	if (await handleBootstrapSelfUpdate(args)) {
		process.exit();
	}
}

if (requiresIsolatedProcess()) {
	process.exitCode = await spawnFullCli();
} else {
	// Entry-point process-structure seam: `cli-main` runs `main()` at module scope and owns
	// `process.exitCode` and any `process.exit()` of its own, so importing it here IS the run - there
	// is no result to forward. It has to be a dynamic import: a static one would evaluate the whole
	// engine graph before the `--version` and bootstrap-repair paths above, which answer without it.
	// A bundled install hands the run to its runtime snapshot's own copy of this entry instead, so
	// an upgrade that rewrites the install cannot remove chunks this session imports later (#2358).
	const entryPath = fileURLToPath(import.meta.url);
	const snapshot = isBundledNode
		? await prepareRuntimeSnapshot(entryPath, findNodePackageDir(dirname(entryPath)), getAgentDir())
		: undefined;
	if (snapshot?.kind === "hand-off") {
		await import(snapshot.entryUrl);
	} else {
		await import("./cli-main.ts");
	}
}
