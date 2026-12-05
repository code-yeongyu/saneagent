import { execFile } from "node:child_process";
import { platform as currentPlatform } from "node:os";
import { promisify } from "node:util";
import type { CodemodeSettings } from "../config/settings.ts";
import {
	createInterpreterProbeCache,
	defaultInterpreterProbeCache,
	type InterpreterProbeCache,
	type ProbeRunOutcome,
} from "./probe-cache.ts";
import { resolveCommandPath as defaultResolveCommandPath, type ResolveCommandPath } from "./resolve-command.ts";

export { type CachedInterpreterProbe, createInterpreterProbeCache, type InterpreterProbeCache } from "./probe-cache.ts";

const execFileAsync = promisify(execFile);
const probeTimeoutMs = 3_000;

export type CodemodeLanguage = "py" | "js" | "rb" | "jl";

export interface InterpreterDetected {
	readonly ok: true;
	readonly path: string;
	readonly version: string;
	readonly resolvedPath?: string;
}

export interface InterpreterUnavailable {
	readonly ok: false;
	readonly reason?: string;
}

export type InterpreterDetection = InterpreterDetected | InterpreterUnavailable;

export interface ExecFileProbeOptions {
	readonly timeoutMs: number;
}
export type ExecFileProbe = (
	command: string,
	args: readonly string[],
	options: ExecFileProbeOptions,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface CreateInterpreterDetectorOptions {
	readonly platform?: NodeJS.Platform;
	readonly execFile?: ExecFileProbe;
	readonly nodeVersion?: string;
	readonly resolveCommandPath?: ResolveCommandPath;
	readonly sharedCache?: InterpreterProbeCache;
}

export interface InterpreterDetector {
	detect(language: CodemodeLanguage): Promise<InterpreterDetection>;
	detectExplicit(path: string): Promise<InterpreterDetection>;
	peek?(language: CodemodeLanguage): InterpreterDetection;
	peekExplicit?(path: string): InterpreterDetection;
}

export interface LanguageAvailability {
	readonly enabled: boolean;
	readonly detected: InterpreterDetection;
}

export type InterpreterAvailability = {
	readonly [Language in CodemodeLanguage]: LanguageAvailability;
};

const unavailable: InterpreterUnavailable = { ok: false };

export function createInterpreterDetector(options: CreateInterpreterDetectorOptions = {}): InterpreterDetector {
	const customExec = options.execFile !== undefined;
	const probe = options.execFile ?? defaultExecFileProbe;
	const hostPlatform = options.platform ?? currentPlatform();
	const nodeVersion = options.nodeVersion ?? process.versions.node;
	const resolveCommand = options.resolveCommandPath ?? defaultResolveCommandPath;
	const sharedCache =
		options.sharedCache ?? (customExec ? createInterpreterProbeCache() : defaultInterpreterProbeCache);
	const cache = new Map<CodemodeLanguage, Promise<InterpreterDetection>>();

	return {
		detect(language) {
			const cached = cache.get(language);
			if (cached !== undefined) return cached;
			const evict = () => {
				if (cache.get(language) === pending) cache.delete(language);
			};
			const pending = detectUncached(
				language,
				hostPlatform,
				probe,
				nodeVersion,
				resolveCommand,
				sharedCache,
				customExec,
			).then(
				(result) => {
					if (!result.ok) evict();
					return result;
				},
				(error) => {
					evict();
					throw error;
				},
			);
			cache.set(language, pending);
			return pending;
		},
		detectExplicit: (path) => probeExplicit(path, probe, resolveCommand, sharedCache),
		peek: (language) => peekLanguage(language, hostPlatform, nodeVersion, resolveCommand, sharedCache),
		peekExplicit: (path) => peekExplicitPath(path, resolveCommand, sharedCache),
	};
}

export function peekInterpreterAvailability(
	settings: CodemodeSettings,
	detector: InterpreterDetector,
): InterpreterAvailability {
	const peekLang = (language: CodemodeLanguage, enabled: boolean): LanguageAvailability => {
		if (!enabled) return { enabled: false, detected: unavailable };
		if (language === "py" && settings.languages.pyInterpreter !== undefined) {
			const path = settings.languages.pyInterpreter;
			return {
				enabled: true,
				detected: detector.peekExplicit
					? detector.peekExplicit(path)
					: { ok: true, path, version: "", resolvedPath: path },
			};
		}
		return {
			enabled: true,
			detected: detector.peek
				? detector.peek(language)
				: language === "js"
					? { ok: true, path: "node", version: process.versions.node }
					: unavailable,
		};
	};
	return {
		py: peekLang("py", settings.languages.py),
		js: peekLang("js", settings.languages.js),
		rb: peekLang("rb", settings.languages.rb),
		jl: peekLang("jl", settings.languages.jl),
	};
}

export async function getInterpreterAvailability(
	settings: CodemodeSettings,
	detector: InterpreterDetector,
): Promise<InterpreterAvailability> {
	const availabilityFor = async (language: CodemodeLanguage, enabled: boolean): Promise<LanguageAvailability> => ({
		enabled,
		detected: enabled ? await detector.detect(language) : unavailable,
	});
	const configured = settings.languages.pyInterpreter;
	const py =
		configured !== undefined && settings.languages.py
			? { enabled: true, detected: await detector.detectExplicit(configured) }
			: await availabilityFor("py", settings.languages.py);
	return {
		py,
		js: await availabilityFor("js", settings.languages.js),
		rb: await availabilityFor("rb", settings.languages.rb),
		jl: await availabilityFor("jl", settings.languages.jl),
	};
}

function peekLanguage(
	language: CodemodeLanguage,
	hostPlatform: NodeJS.Platform,
	nodeVersion: string,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
): InterpreterDetection {
	if (language === "js") return { ok: true, path: "node", version: nodeVersion };
	for (const candidate of candidatesFor(language, hostPlatform)) {
		const { command, args } = candidateInvocation(candidate);
		const resolvedPath = resolveCommand(command);
		if (resolvedPath === undefined) continue;
		const cached = sharedCache.peek(resolvedPath, args);
		return { ok: true, path: candidate, version: cached?.version ?? "", resolvedPath };
	}
	return unavailable;
}

function peekExplicitPath(
	path: string,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
): InterpreterDetection {
	const resolvedPath = resolveCommand(path);
	if (resolvedPath === undefined) return explicitUnavailable(path, "could not run (executable not found)");
	return { ok: true, path, version: sharedCache.peek(resolvedPath, [])?.version ?? "", resolvedPath };
}

function explicitUnavailable(path: string, detail: string): InterpreterUnavailable {
	return { ok: false, reason: `languages.pyInterpreter "${path}" ${detail}; Python is unavailable in this session` };
}

async function runVersionProbe(
	command: string,
	args: readonly string[],
	probe: ExecFileProbe,
): Promise<ProbeRunOutcome> {
	try {
		const result = await probe(command, [...args, "--version"], { timeoutMs: probeTimeoutMs });
		const version = parseVersion(`${result.stdout}\n${result.stderr}`);
		return version === null ? { ok: false, detail: "did not report a Python version" } : { ok: true, version };
	} catch (error) {
		const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
		return { ok: false, detail: `could not run (${detail})` };
	}
}

async function probeExplicit(
	path: string,
	probe: ExecFileProbe,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
): Promise<InterpreterDetection> {
	const resolvedPath = resolveCommand(path);
	const run = (): Promise<ProbeRunOutcome> => runVersionProbe(path, [], probe);
	const outcome = resolvedPath === undefined ? await run() : await sharedCache.getOrProbe(resolvedPath, [], run);
	return outcome.ok
		? { ok: true, path, version: outcome.version, resolvedPath: path }
		: explicitUnavailable(path, outcome.detail);
}

async function detectUncached(
	language: CodemodeLanguage,
	hostPlatform: NodeJS.Platform,
	probe: ExecFileProbe,
	nodeVersion: string,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
	customExec: boolean,
): Promise<InterpreterDetection> {
	if (language === "js") return { ok: true, path: "node", version: nodeVersion };
	for (const candidate of candidatesFor(language, hostPlatform)) {
		const { command, args } = candidateInvocation(candidate);
		const resolvedPath = resolveCommand(command);
		if (resolvedPath === undefined && !customExec) continue;
		const run = (): Promise<ProbeRunOutcome> => runVersionProbe(command, args, probe);
		const outcome = resolvedPath === undefined ? await run() : await sharedCache.getOrProbe(resolvedPath, args, run);
		if (outcome.ok) {
			return {
				ok: true,
				path: candidate,
				version: outcome.version,
				...(resolvedPath === undefined ? {} : { resolvedPath }),
			};
		}
	}
	return unavailable;
}

function candidatesFor(language: CodemodeLanguage, hostPlatform: NodeJS.Platform): readonly string[] {
	if (language === "py") return hostPlatform === "win32" ? ["python", "py -3", "python3"] : ["python3", "python"];
	if (language === "rb") return ["ruby"];
	return language === "jl" ? ["julia"] : [];
}

function candidateInvocation(candidate: string): { readonly command: string; readonly args: readonly string[] } {
	const [command, ...args] = candidate.split(" ");
	return { command: command ?? candidate, args };
}

function parseVersion(output: string): string | null {
	return /(?:Python|ruby|julia)\s+(?:version\s+)?v?(\d+(?:\.\d+){1,3})/i.exec(output.trim())?.[1] ?? null;
}

async function defaultExecFileProbe(
	command: string,
	args: readonly string[],
	options: ExecFileProbeOptions,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
	const result = await execFileAsync(command, [...args], { timeout: options.timeoutMs });
	return { stdout: String(result.stdout), stderr: String(result.stderr) };
}
