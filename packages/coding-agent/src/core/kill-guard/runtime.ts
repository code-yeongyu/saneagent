/**
 * The kill guard's runtime layer (senpi#5349, DESIGN-12096 §4' L2): a shim directory
 * `<agent dir>/kill-guard/<version>/` written once per version, and the environment that puts it first on PATH, points
 * BASH_ENV at its wrapper and exports what the shims need. The host activates it at session start (the `kill-guard`
 * builtin) and `getShellEnv()` plus the eval kernels' session environment carry it to every agent-spawned process.
 * POSIX only: on Windows nothing is installed.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import { isBunBinary, VERSION } from "../../config.ts";
import {
	KILL_GUARD_BASH_ENV,
	KILL_GUARD_JUDGE_DEADLINE_SECONDS,
	KILL_GUARD_PROMPT_HOOK_PREFIX,
	KILL_GUARD_SHIM_MARKER,
	type KillGuardShimFiles,
	killGuardPromptCommand,
	renderKillGuardShims,
} from "./shim-script.ts";

export { KILL_GUARD_SHIM_MARKER, renderKillGuardShims } from "./shim-script.ts";

export interface KillGuardRuntime {
	readonly dir: string;
	readonly bashEnv: string;
	/** The executable the shims run the judge with: the compiled binary, or the JS runtime for `entry`. */
	readonly exec: string;
	/** The judge entry script for an npm or source install; absent for the compiled binary's hidden subcommand. */
	readonly entry: string | undefined;
	readonly agentPid: number;
	readonly protectedPids: readonly number[];
}

/**
 * Writes the shim directory for `version` under `root` when it is missing or stale: staged in a temp directory and
 * renamed into place, so a reader sees either no directory or a complete one. Returns the directory.
 */
export function installKillGuardShims(
	root: string,
	version: string,
	options: { readonly deadlineSeconds?: number } = {},
): string {
	const dir = shimDirectory(root, version);
	const files = renderKillGuardShims(dir, options.deadlineSeconds ?? KILL_GUARD_JUDGE_DEADLINE_SECONDS);
	if (matches(dir, files)) return dir;
	mkdirSync(root, { recursive: true });
	const staged = mkdtempSync(join(root, ".staging-"));
	try {
		for (const [name, content] of Object.entries(files)) {
			writeFileSync(join(staged, name), content, { mode: name.endsWith(".sh") ? 0o644 : 0o755 });
		}
		writeFileSync(join(staged, KILL_GUARD_SHIM_MARKER), "");
		place(staged, dir, files);
	} finally {
		rmSync(staged, { recursive: true, force: true });
	}
	return dir;
}

function shimDirectory(root: string, version: string): string {
	return join(root, version.replace(/[^A-Za-z0-9._-]/g, "_"));
}

function matches(dir: string, files: KillGuardShimFiles): boolean {
	if (!existsSync(join(dir, KILL_GUARD_SHIM_MARKER))) return false;
	return Object.entries(files).every(([name, content]) => {
		try {
			return readFileSync(join(dir, name), "utf8") === content;
		} catch {
			return false;
		}
	});
}

/** Renames the staged directory into place; a same-version directory with stale content is swapped out first. */
function place(staged: string, dir: string, files: KillGuardShimFiles): void {
	try {
		renameSync(staged, dir);
		return;
	} catch (error) {
		if (matches(dir, files)) return;
		if (!existsSync(dir)) throw error;
	}
	const stale = mkdtempSync(join(dirname(dir), ".stale-"));
	rmSync(stale, { recursive: true, force: true });
	renameSync(dir, stale);
	try {
		renameSync(staged, dir);
	} finally {
		rmSync(stale, { recursive: true, force: true });
	}
}

/**
 * Match the wrapper's full path, without reading files on the session path. Older
 * environments have no path marker; their interactive hook identifies the outer shim directory.
 */
function isKillGuardBashEnv(base: NodeJS.ProcessEnv, wrapper: string): boolean {
	const path = base.BASH_ENV;
	if (path === undefined || base.SENPI_KILL_GUARD_USER_BASH_ENV === undefined) return false;
	if (base.SENPI_KILL_GUARD_BASH_ENV !== undefined) return path === base.SENPI_KILL_GUARD_BASH_ENV;
	return (
		path === wrapper ||
		(basename(path) === KILL_GUARD_BASH_ENV && base.PROMPT_COMMAND === killGuardPromptCommand(dirname(path)))
	);
}

/**
 * Whether bash started with this inherited SHLVL counts as nested (level >= 2 after its own increment). A top-level
 * non-interactive bash skips BASH_ENV when its stdin is a socket (bash's rshd rule) or sshd started it, and SHLVL >= 999
 * makes bash reset the level to 1.
 */
function nestedShellLevel(level: string | undefined): boolean {
	return level !== undefined && /^[1-9]\d{0,2}$/.test(level) && Number(level) < 999;
}

/**
 * The variables that carry `runtime` into a process started with `base`: the shim directory first on PATH (once),
 * BASH_ENV on the wrapper with the user's own BASH_ENV kept in `SENPI_KILL_GUARD_USER_BASH_ENV` (also when `base`
 * already carries a kill-guard BASH_ENV from an outer agent), PROMPT_COMMAND on the hook that carries the same `kill`
 * wrapper into interactive bash with the user's own PROMPT_COMMAND kept the same way in
 * `SENPI_KILL_GUARD_USER_PROMPT_COMMAND` (an outer agent's hook is never captured as the user's: it would eval itself
 * forever), the judge exports, and `SHLVL=1` when `base` has no usable level, so bash reads BASH_ENV whatever its
 * stdin is.
 */
export function killGuardEnvironment(base: NodeJS.ProcessEnv, runtime: KillGuardRuntime): Record<string, string> {
	const pathKey = Object.keys(base).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const rest = (base[pathKey] ?? "").split(delimiter).filter((entry) => entry !== "" && entry !== runtime.dir);
	const userBashEnv = isKillGuardBashEnv(base, runtime.bashEnv) ? base.SENPI_KILL_GUARD_USER_BASH_ENV : base.BASH_ENV;
	const userPromptCommand = base.PROMPT_COMMAND?.startsWith(KILL_GUARD_PROMPT_HOOK_PREFIX)
		? base.SENPI_KILL_GUARD_USER_PROMPT_COMMAND
		: base.PROMPT_COMMAND;
	return {
		[pathKey]: [runtime.dir, ...rest].join(delimiter),
		BASH_ENV: runtime.bashEnv,
		SENPI_KILL_GUARD_BASH_ENV: runtime.bashEnv,
		SENPI_KILL_GUARD_USER_BASH_ENV: userBashEnv ?? "",
		PROMPT_COMMAND: killGuardPromptCommand(runtime.dir),
		SENPI_KILL_GUARD_USER_PROMPT_COMMAND: userPromptCommand ?? "",
		SENPI_KILL_GUARD_PROTECTED: runtime.protectedPids.join(","),
		SENPI_KILL_GUARD_EXEC: runtime.exec,
		SENPI_KILL_GUARD_EXEC_ENTRY: runtime.entry ?? "",
		SENPI_KILL_GUARD_AGENT_PID: String(runtime.agentPid),
		...(nestedShellLevel(base.SHLVL) ? {} : { SHLVL: "1" }),
	};
}

/**
 * The judge entry for this layout: none in the compiled binary (the shims call its hidden `__kill-guard` subcommand);
 * `check-entry` beside this file in the source tree and the unbundled `dist`; `kill-guard-check.js` beside the chunk
 * this module lands in for the npm bundle (the bundle build checks that they share a directory).
 */
function judgeEntry(): string | undefined {
	if (isBunBinary) return undefined;
	const here = import.meta.url;
	if (/\/core\/kill-guard\/runtime\.(ts|js)$/.test(here)) {
		return fileURLToPath(new URL(here.endsWith(".ts") ? "./check-entry.ts" : "./check-entry.js", here));
	}
	return fileURLToPath(new URL("./kill-guard-check.js", here));
}

/**
 * The installed runtimes, one per agent dir, and each holder's runtime in activation order: the most recently activated
 * remaining holder's runtime is active. A realm registry (omo#12965): every engine copy's sessions activate and release
 * here, so a holder in one copy and a holder in another see one active runtime. Records another copy built are read
 * structurally (`isKillGuardRuntime`).
 */
interface KillGuardRuntimes {
	/** The record installed for `agentDir`, or the one `make(first)` builds (`first`: any installed record). */
	activate(holder: object, agentDir: string, make: (first: unknown) => unknown): unknown;
	release(holder: object): void;
	active(): unknown;
	/**
	 * The record installed for `agentDir` while a live holder in any copy holds it (senpi#5369). Optional: a registry an
	 * older copy created lacks it, and callers then use their own copy's record for that dir or refuse.
	 */
	held?(agentDir: string): unknown;
}

const killGuardRuntimes = realmRegistry(
	"@code-yeongyu/senpi/kill-guard/v1",
	(): KillGuardRuntimes => {
		const installed = new Map<string, unknown>();
		const holders = new Map<object, unknown>();
		return {
			activate: (holder, agentDir, make) => {
				let runtime = installed.get(agentDir);
				if (runtime === undefined) {
					runtime = make([...installed.values()][0]);
					installed.set(agentDir, runtime);
				}
				holders.delete(holder);
				holders.set(holder, runtime);
				return runtime;
			},
			release: (holder) => {
				holders.delete(holder);
			},
			active: () => {
				let active: unknown;
				for (const runtime of holders.values()) active = runtime;
				return active;
			},
			held: (agentDir) => {
				const runtime = installed.get(agentDir);
				if (runtime === undefined) return undefined;
				for (const held of holders.values()) if (held === runtime) return runtime;
				return undefined;
			},
		};
	},
	(value): value is KillGuardRuntimes => hasFunctions(value, ["activate", "release", "active"]),
);
/**
 * The record each of this copy's holders uses, in activation order: the shared record, or this copy's own when the
 * shared one is unreadable. An unreadable active record falls back to the newest of these, so the guard stays on.
 */
const ownRecords = new Map<object, KillGuardRuntime>();
/** This copy's own record per agent dir, built only when the shared record for that dir is unreadable. */
const localRuntimes = new Map<string, KillGuardRuntime>();

const isNumberArray = (value: unknown): value is readonly number[] =>
	Array.isArray(value) && value.every((entry) => typeof entry === "number");

/** A runtime record another copy may have built: every field present with its type. */
function isKillGuardRuntime(value: unknown): value is KillGuardRuntime {
	if (typeof value !== "object" || value === null) return false;
	const field = (name: keyof KillGuardRuntime): unknown => Reflect.get(value, name);
	const entry = field("entry");
	return (
		typeof field("dir") === "string" &&
		typeof field("bashEnv") === "string" &&
		typeof field("exec") === "string" &&
		(entry === undefined || typeof entry === "string") &&
		typeof field("agentPid") === "number" &&
		isNumberArray(field("protectedPids"))
	);
}

export interface ActivateKillGuardRuntimeOptions {
	/** Whoever keeps the runtime active (one per session); the runtime stays active until every holder releases. */
	readonly holder: object;
	readonly agentDir: string;
	/** Read once per process: the protected set does not change while the agent runs. */
	readonly protectedPids: () => readonly number[];
	readonly platform?: NodeJS.Platform;
	/** Told when the shared record for this agent dir is unreadable and this copy's own record is used instead. */
	readonly warn?: (message: string) => void;
}

function buildRuntime(agentDir: string, protectedPids: readonly number[]): KillGuardRuntime {
	const dir = installKillGuardShims(join(agentDir, "kill-guard"), VERSION);
	return Object.freeze({
		dir,
		bashEnv: join(dir, KILL_GUARD_BASH_ENV),
		exec: process.execPath,
		entry: judgeEntry(),
		agentPid: process.pid,
		protectedPids,
	});
}

/** Installs (once per agent dir) and activates the runtime layer for this process; `undefined` on Windows. */
export function activateKillGuardRuntime(options: ActivateKillGuardRuntimeOptions): KillGuardRuntime | undefined {
	if ((options.platform ?? process.platform) === "win32") return undefined;
	const shared = killGuardRuntimes.activate(options.holder, options.agentDir, (first) => {
		const firstPids = typeof first === "object" && first !== null ? Reflect.get(first, "protectedPids") : undefined;
		return buildRuntime(options.agentDir, isNumberArray(firstPids) ? firstPids : options.protectedPids());
	});
	ownRecords.delete(options.holder);
	if (isKillGuardRuntime(shared)) {
		ownRecords.set(options.holder, shared);
		return shared;
	}
	// The guard stays on: an unreadable shared record never reads as "no runtime".
	let local = localRuntimes.get(options.agentDir);
	if (local === undefined) {
		local = buildRuntime(options.agentDir, options.protectedPids());
		localRuntimes.set(options.agentDir, local);
	}
	ownRecords.set(options.holder, local);
	options.warn?.(`[senpi:kill-guard] shared record unreadable; local record in use for ${options.agentDir}`);
	return local;
}

/**
 * Drops one holder (its session ended, or its user switched the guard off); the other holders keep theirs, and the
 * runtime layer stops reaching new processes once none is left.
 */
export function releaseKillGuardRuntime(holder: object): void {
	ownRecords.delete(holder);
	killGuardRuntimes.release(holder);
}

/** Shim directories this copy already reported it could not restore, so the warning is said once per directory. */
const unrestored = new Set<string>();
/** The restore check running per shim directory: at most one at a time. */
const restoring = new Map<string, Promise<void>>();

/**
 * Starts a check that the active record's shim directory is present (senpi#5364), off the hand-out path: building a
 * spawn environment stays synchronous and touches no file (no-sync-in-session-path), so each hand-out starts at most one
 * asynchronous check. A directory deleted while senpi runs (a cache clean, a manual `rm`) is restored, staged and
 * renamed into place, for the commands started after it is back. One that cannot be restored here (another engine
 * version's record, a failed write) is reported once on stderr, because the runtime check is off until it is back.
 */
function withShimsPresent(runtime: KillGuardRuntime): KillGuardRuntime {
	if (!restoring.has(runtime.dir))
		restoring.set(
			runtime.dir,
			restoreShims(runtime).finally(() => restoring.delete(runtime.dir)),
		);
	return runtime;
}

async function present(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false,
	);
}

async function restoreShims(runtime: KillGuardRuntime): Promise<void> {
	if ((await present(join(runtime.dir, KILL_GUARD_SHIM_MARKER))) && (await present(runtime.bashEnv))) return;
	const root = dirname(runtime.dir);
	if (shimDirectory(root, VERSION) !== runtime.dir) {
		reportUnrestored(runtime.dir, `it belongs to another senpi version than ${VERSION}`);
		return;
	}
	try {
		await mkdir(root, { recursive: true });
		const staged = await mkdtemp(join(root, ".staging-"));
		try {
			const files = renderKillGuardShims(runtime.dir, KILL_GUARD_JUDGE_DEADLINE_SECONDS);
			for (const [name, content] of Object.entries(files)) {
				await writeFile(join(staged, name), content, { mode: name.endsWith(".sh") ? 0o644 : 0o755 });
			}
			await writeFile(join(staged, KILL_GUARD_SHIM_MARKER), "");
			await placeRestored(staged, runtime.dir);
		} finally {
			await rm(staged, { recursive: true, force: true });
		}
		unrestored.delete(runtime.dir);
	} catch (error) {
		reportUnrestored(runtime.dir, error instanceof Error ? error.message : String(error));
	}
}

/** Renames the staged directory into place; an incomplete directory left behind (one file deleted) is swapped out. */
async function placeRestored(staged: string, dir: string): Promise<void> {
	if (!(await present(dir))) {
		await rename(staged, dir);
		return;
	}
	const stale = await mkdtemp(join(dirname(dir), ".stale-"));
	await rm(stale, { recursive: true, force: true });
	await rename(dir, stale);
	try {
		await rename(staged, dir);
	} finally {
		await rm(stale, { recursive: true, force: true });
	}
}

function reportUnrestored(dir: string, why: string): void {
	if (unrestored.has(dir)) return;
	unrestored.add(dir);
	process.stderr.write(
		`[senpi:kill-guard] shim directory ${dir} is missing and was not restored (${why}); the runtime kill check is off for new commands\n`,
	);
}

function activeKillGuardRuntime(): KillGuardRuntime | undefined {
	const active: unknown = killGuardRuntimes.active();
	if (active === undefined) return undefined;
	if (isKillGuardRuntime(active)) return withShimsPresent(active);
	let own: KillGuardRuntime | undefined;
	for (const record of ownRecords.values()) own = record;
	return own === undefined ? undefined : withShimsPresent(own);
}

export function withKillGuardRuntime(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const active = activeKillGuardRuntime();
	return active === undefined ? env : { ...env, ...killGuardEnvironment(env, active) };
}

/**
 * The record a live holder in any copy holds for `agentDir`, read from the shared registry (senpi#5369); `undefined`
 * only when that registry answers that no holder holds one. When the registry predates `held` (an older copy created
 * it) or its record is unreadable, the newest of this copy's held records installed under `agentDir`. Fails closed:
 * when neither names this dir's layer, it says why on stderr and throws, and never hands out another session's layer.
 */
function heldKillGuardRuntime(agentDir: string): KillGuardRuntime | undefined {
	const answers = hasFunctions(killGuardRuntimes, ["held"]);
	const shared: unknown = answers ? killGuardRuntimes.held?.(agentDir) : undefined;
	if (answers && shared === undefined) return undefined;
	if (isKillGuardRuntime(shared)) return shared;
	const root = `${join(agentDir, "kill-guard")}${sep}`;
	let own: KillGuardRuntime | undefined;
	for (const record of ownRecords.values()) if (record.dir.startsWith(root)) own = record;
	if (own !== undefined) return own;
	const why = answers
		? "its shared record is unreadable"
		: "the shared registry predates held() (an older senpi copy)";
	const message = `[senpi:kill-guard] refusing the runtime layer for ${agentDir}: ${why} and this copy holds none for it; another session's layer is never used in its place`;
	process.stderr.write(`${message}\n`);
	throw new Error(message);
}

/**
 * The runtime layer's variables for a kernel session environment built on `base`; empty when none is active. With
 * `agentDir`, the session's own layer when a holder holds one for that dir, else the active one when no holder does
 * (senpi#5369); throws when the holder's layer for that dir cannot be resolved.
 */
export function activeKillGuardEnvironment(base: NodeJS.ProcessEnv, agentDir?: string): Record<string, string> {
	const held = agentDir === undefined ? undefined : heldKillGuardRuntime(agentDir);
	const active = held === undefined ? activeKillGuardRuntime() : withShimsPresent(held);
	return active === undefined ? {} : killGuardEnvironment(base, active);
}
