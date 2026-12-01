/**
 * `bun` for agent shells inside a `bun build --compile` executable.
 *
 * Bun Shell resolves a `bun` command to `process.execPath` when no `bun` is on PATH. In a compiled
 * executable that is the app itself, and without `BUN_BE_BUN=1` the app runs its own entrypoint: an
 * agent's `bun test` boots a second agent and its reply comes back as exit-0 output (omo#9362). The
 * child cannot tell it was meant to be Bun (argv and argv0 match a normal launch), so the fix lives
 * on the parent side: agent shells get a directory APPENDED to PATH whose `bun`/`bunx` run this
 * executable with `BUN_BE_BUN=1`. Appending keeps a user's own Bun on PATH in front, and the variable
 * is set only for that one command, so the engine's own self-spawns keep running the engine.
 *
 * Under an adopted engine trust generation (omo#10762) each generation gets its own directory, and
 * its shims set that generation for their own exec only (`bundled-bun-shim.ts`).
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { access, chmod, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { getAgentDir } from "../config.ts";
import { adoptedEngineTrust } from "../engine-trust/adopted.ts";
import type { EngineTrustMarker } from "../engine-trust/marker.ts";
import { cmdShimFiles, posixShimFiles, type ShimFiles } from "./bundled-bun-shim.ts";

/** Facts about the running process; injectable so the decision is testable on any runtime. */
export interface BundledBunHost {
	readonly main: string | undefined;
	readonly execPath: string;
	readonly platform: NodeJS.Platform;
	readonly shimRoots: readonly string[];
	/** The generation this process adopted; absent for a process that runs without one. */
	readonly trust?: EngineTrustMarker | undefined;
}

/** Bun's embedded filesystem root: `/$bunfs/` on POSIX, `<drive>:\~BUN\` on Windows. */
const EMBEDDED_ENTRY = /^(?:\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/;

function isCompiledBunExecutable(main: string | undefined): boolean {
	return main !== undefined && EMBEDDED_ENTRY.test(main);
}

function currentHost(): BundledBunHost {
	const bun = (globalThis as { Bun?: { main?: string } }).Bun;
	return {
		main: bun?.main,
		execPath: process.execPath,
		platform: process.platform,
		shimRoots: [join(getAgentDir(), "bundled-bun"), join(tmpdir(), "senpi-bundled-bun")],
		trust: adoptedEngineTrust(),
	};
}

function shimFiles(host: BundledBunHost, dir: string): ShimFiles {
	return host.platform === "win32"
		? cmdShimFiles(host.execPath, dir, host.trust)
		: posixShimFiles(host.execPath, dir, host.trust);
}

/**
 * Today's key without a generation. With one, the key adds every input the shim's bytes depend on,
 * so two generations, or one generation under two launch kinds, never share a directory.
 */
function shimKey(host: BundledBunHost): string {
	const { trust } = host;
	if (trust === undefined) return host.execPath;
	const closure = trust.defaults === null ? "opt-in" : `${trust.defaults.file}\0${trust.defaults.dir}`;
	return [host.execPath, trust.file, closure, trust.owner, trust.fallbackReason ?? "complete"].join("\0");
}

/** The shims and their directory sit in the agent dir, which keeps its files private: owner only, whatever the umask. */
const PRIVATE_DIR = 0o700;
const PRIVATE_SHIM = 0o700;
const PRIVATE_RECORD = 0o600;

function writeIfChanged(path: string, content: string, mode: number): void {
	let current: string | undefined;
	try {
		current = readFileSync(path, "utf8");
	} catch {}
	if (current !== content) {
		const staged = `${path}.${process.pid}.tmp`;
		writeFileSync(staged, content, { mode });
		renameSync(staged, path);
	}
	chmodSync(path, mode);
}

/** The generation file a shim directory was written for, so a later start can tell whether it is still in use. */
const GENERATION_RECORD = ".generation";
const LEGACY_POSIX_GENERATION = /NODE_EXTRA_CA_CERTS='((?:[^']|'\\'')*)'/u;
const LEGACY_CMD_GENERATION = /set "NODE_EXTRA_CA_CERTS=([^"\r\n]*)"/u;

async function readText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}

/** The generation file a shim directory serves: its record, or (written before the record existed) its launcher's text. */
async function generationOf(dir: string): Promise<string | undefined> {
	const recorded = await readText(join(dir, GENERATION_RECORD));
	if (recorded !== undefined) return recorded;
	const posix = (await readText(join(dir, "bun")))?.match(LEGACY_POSIX_GENERATION)?.[1];
	if (posix !== undefined) return posix.replaceAll(`'\\''`, "'");
	return (await readText(join(dir, "bun.cmd")))?.match(LEGACY_CMD_GENERATION)?.[1]?.replaceAll("%%", "%");
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * senpi#7668: each start under a trust generation writes its own directory, keyed by that start's generation file,
 * which the generation's owner deletes when the start ends. A directory whose generation file is gone serves no
 * live engine, so it is removed; a live engine's generation file exists, and a directory without a generation
 * (no adopted trust) is keyed by the executable alone and is never swept. It runs in the background: nothing waits
 * for cleanup, and the session path stays free of synchronous work.
 */
export async function sweepFinishedGenerations(root: string, keep: string): Promise<void> {
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return;
	}
	for (const name of names) {
		const dir = join(root, name);
		if (dir === keep) continue;
		const generation = await generationOf(dir);
		if (generation === undefined || generation === "" || (await exists(generation))) continue;
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

function materialize(root: string, host: BundledBunHost): string | undefined {
	const dir = join(root, createHash("sha256").update(shimKey(host)).digest("hex").slice(0, 16));
	try {
		mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
		// A directory an earlier version created world-readable is narrowed too, off the session path.
		for (const created of [root, dir]) void chmod(created, PRIVATE_DIR).catch(() => undefined);
		for (const [name, content] of shimFiles(host, dir)) writeIfChanged(join(dir, name), content, PRIVATE_SHIM);
		if (host.trust !== undefined) {
			writeIfChanged(join(dir, GENERATION_RECORD), host.trust.file, PRIVATE_RECORD);
			void sweepFinishedGenerations(root, dir);
		}
		return dir;
	} catch {
		return undefined;
	}
}

const resolved = new Map<string, string | undefined>();

/**
 * The directory holding this executable's `bun`/`bunx` commands, created on first use; `undefined`
 * outside a compiled executable, or when no candidate root is writable.
 */
export function bundledBunDir(host: BundledBunHost = currentHost()): string | undefined {
	if (!isCompiledBunExecutable(host.main)) return undefined;
	const key = `${shimKey(host)}\0${host.shimRoots.join("\0")}`;
	if (!resolved.has(key)) {
		let dir: string | undefined;
		for (const root of host.shimRoots) {
			dir = materialize(root, host);
			if (dir !== undefined) break;
		}
		resolved.set(key, dir);
	}
	return resolved.get(key);
}

/** `env` with the bundled `bun` directory appended to its PATH when this process is a compiled executable. */
export function withBundledBunCommands(env: NodeJS.ProcessEnv, host?: BundledBunHost): NodeJS.ProcessEnv {
	const dir = bundledBunDir(host);
	if (dir === undefined) return env;
	const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const entries = (env[pathKey] ?? "").split(delimiter).filter(Boolean);
	if (entries.includes(dir)) return env;
	return { ...env, [pathKey]: [...entries, dir].join(delimiter) };
}
