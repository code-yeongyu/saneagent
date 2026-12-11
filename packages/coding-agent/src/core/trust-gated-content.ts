import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { CONFIG_DIR_NAME } from "../config.ts";
import { MAX_PARENT_CONFIG_SEARCH_DEPTH } from "../nearest-parent-config.ts";
import { resolvePath } from "../utils/paths.ts";
import { configuredInstructionStopAt, instructionKeyOf } from "./instruction-scope.ts";
import { stripBom } from "../utils/text.ts";
import { PROJECT_RULE_SUBDIRS, RULE_FILE_EXTENSIONS } from "./extensions/builtin/rules/rules/constants.ts";
import {
	exists,
	type FolderProbe,
	lstatEntry,
	readText,
	realPath,
	runAsync,
	runReadingSync,
	runSync,
	type Walk,
} from "./trust-walk.ts";

/**
 * The ONE definition of project content that asks for a trust decision, shared by the trust check, the settings
 * loader, the write gates and the desktop (which imports it rather than listing names). Reading project content needs
 * a decided trust regardless of this list; the list decides when the user is asked.
 */
export const TRUST_GATED_PROJECT_CONTENT = Object.freeze({
	configDirs: Object.freeze([".pi", ".senpi"]),
	files: Object.freeze([
		"settings.json",
		"settings.jsonc",
		"mcp.json",
		"hooks.json",
		"hooks-state.json",
		"websearch.json",
		"loop.md",
		"permissions-approved.jsonl",
		"codemode.json",
		"SYSTEM.md",
		"APPEND_SYSTEM.md",
	]),
	directories: Object.freeze(["extensions", "skills", "prompts", "themes"]),
	/**
	 * Entries only the current config dir's own loaders discover, so they ask for a trust decision in the
	 * current folder's config dir alone, never in the legacy config dirs. The ACP loader reads no legacy
	 * `.pi/acp.json`, so a legacy file alone must not ask for a trust decision (senpi#7954).
	 */
	currentConfigDirFiles: Object.freeze(["acp.json"]),
});

/** The project-root MCP file the agent dir's MCP settings import when `importConfigs` names `"claude"`. */
const CLAUDE_MCP_FILE = ".mcp.json";

export interface ProjectSettingsSource {
	readonly path: string;
	readonly format: "json" | "jsonc";
	readonly reason: "explicit-jsonc" | "json-only";
	readonly scope: "project";
}

function projectConfigDirNames(): string[] {
	return [...new Set([CONFIG_DIR_NAME, ...TRUST_GATED_PROJECT_CONTENT.configDirs])];
}

function* homeDirectory(home?: string): Walk<string, FolderProbe> {
	return yield* realPath(resolvePath(home ?? (process.env.HOME || homedir())));
}

/** True when `dir` (canonical) is the user's home or a folder above it: never a project (#2465). */
function isHomeOrAboveDir(dir: string, homeDir: string): boolean {
	return dir === homeDir || homeDir.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

const WORLD_WRITABLE = 0o002;

/**
 * The folder whose `<cfg>` holds the project settings: the nearest folder at or above `cwd`, below home, whose
 * `<cfg>` is a real directory (a symlinked `<cfg>` is skipped). An ancestor `<cfg>` inside a world-writable folder
 * (such as `/tmp`) is ignored, since any local user can create it; cwd's own `<cfg>` always counts.
 */
function* projectSettingsDirectory(cwd: string, home: string, stopAt: string | undefined): Walk<string, FolderProbe> {
	const startDir = resolvePath(cwd);
	const canWriteCheck = process.platform !== "win32";
	let currentDir = startDir;
	for (let depth = 0; depth <= MAX_PARENT_CONFIG_SEARCH_DEPTH; depth += 1) {
		const realDir = yield* realPath(currentDir);
		if (realDir === home) break;
		const configDir = join(currentDir, CONFIG_DIR_NAME);
		const configStat = yield* lstatEntry(configDir);
		if (configStat?.isDirectory === true) {
			if (currentDir === startDir || !canWriteCheck) return configDir;
			const folderStat = yield* lstatEntry(currentDir);
			if (folderStat !== undefined && (folderStat.mode & WORLD_WRITABLE) === 0) return configDir;
		}
		const parentDir = dirname(currentDir);
		// omo#15455: `stopAt` is the last folder the walk reads (inclusive, canonical); nothing above it is a project.
		if (parentDir === currentDir || (stopAt !== undefined && realDir === stopAt)) break;
		currentDir = parentDir;
	}
	return join(startDir, CONFIG_DIR_NAME);
}

/** The project settings file the loader reads: `settings.jsonc`, else `settings.json`, in the walk's folder. */
function* projectSettingsSource(
	cwd: string,
	homeDir: string | undefined,
	stopAt: string | undefined,
): Walk<ProjectSettingsSource | undefined, FolderProbe> {
	const directory = yield* projectSettingsDirectoryFrom(cwd, homeDir, stopAt);
	const jsoncPath = join(directory, "settings.jsonc");
	if (yield* exists(jsoncPath))
		return { path: jsoncPath, format: "jsonc", reason: "explicit-jsonc", scope: "project" };
	const jsonPath = join(directory, "settings.json");
	if (yield* exists(jsonPath)) return { path: jsonPath, format: "json", reason: "json-only", scope: "project" };
	return undefined;
}

/** `projectSettingsDirectory` below `homeDir` (the user's home when absent), resolved to its real path first. */
function* projectSettingsDirectoryFrom(
	cwd: string,
	homeDir: string | undefined,
	stopAt: string | undefined,
): Walk<string, FolderProbe> {
	return yield* projectSettingsDirectory(cwd, yield* homeDirectory(homeDir), stopAt);
}

export function resolveProjectSettingsDirectory(cwd: string, homeDir?: string, stopAt?: string): string {
	return runSync(projectSettingsDirectoryFrom(cwd, homeDir, stopAt));
}

export function resolveProjectSettingsSource(
	cwd: string,
	homeDir?: string,
	stopAt?: string,
): ProjectSettingsSource | undefined {
	return runSync(projectSettingsSource(cwd, homeDir, stopAt));
}

/** The nearest folder at or above `dir` that holds `.git`, as spelled; undefined outside a repository. */
function* findGitRepoRoot(dir: string): Walk<string | undefined, FolderProbe> {
	let currentDir = dir;
	while (!(yield* exists(join(currentDir, ".git")))) {
		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) return undefined;
		currentDir = parentDir;
	}
	return currentDir;
}

/**
 * The project `.agents/skills` directories for `cwd`, nearest first: one per folder from cwd up to the git root (or
 * the filesystem root), stopping below the user's home. The ONE walk both the trust check and the loader use (#3420
 * review): paths stay as spelled, and each folder's real path decides whether it is home or above.
 */
export function* agentsSkillDirs(cwd: string, stopAt?: string): Walk<string[], FolderProbe> {
	const homeDir = yield* homeDirectory();
	const startDir = resolvePath(cwd);
	const gitRepoRoot = yield* findGitRepoRoot(startDir);
	const dirs: string[] = [];
	let currentDir = startDir;
	for (;;) {
		const realDir = yield* realPath(currentDir);
		if (isHomeOrAboveDir(realDir, homeDir)) break;
		dirs.push(join(currentDir, ".agents", "skills"));
		if (currentDir === gitRepoRoot) break;
		if (stopAt !== undefined && realDir === stopAt) break;
		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}
	return dirs;
}

/**
 * True when the agent dir's MCP settings (`<agentDir>/mcp.json`) import Claude configs, so the MCP loader reads a
 * project's root `.mcp.json`. Mirrors the loader's `settings.importConfigs` schema (an array of `"claude"` only; any
 * other value is dropped to the default, which imports nothing). A file the loader cannot read imports nothing either.
 */
function* importsClaudeMcpConfig(agentDir: string): Walk<boolean> {
	const text = yield* readText(join(agentDir, "mcp.json"));
	let parsed: unknown;
	try {
		parsed = text === undefined ? undefined : JSON.parse(stripBom(text));
	} catch {
		return false;
	}
	const settings: unknown =
		typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "settings") : undefined;
	const importConfigs: unknown =
		typeof settings === "object" && settings !== null ? Reflect.get(settings, "importConfigs") : undefined;
	return (
		Array.isArray(importConfigs) &&
		importConfigs.length > 0 &&
		importConfigs.every((entry: unknown) => entry === "claude")
	);
}

function* trustGatedContent(cwd: string, agentDir: string): Walk<string[]> {
	const found = new Set<string>();
	const currentDir = yield* realPath(resolvePath(cwd));
	if (!isHomeOrAboveDir(currentDir, yield* homeDirectory())) {
		const home = process.env.HOME || homedir();
		const stopAtPath = configuredInstructionStopAt({ agentDir, env: process.env });
		const stopAt = stopAtPath === undefined ? undefined : instructionKeyOf(yield* realPath(stopAtPath));
		const settings = yield* projectSettingsSource(cwd, home, stopAt);
		if (settings !== undefined) found.add(settings.path);
		const names = [...TRUST_GATED_PROJECT_CONTENT.files, ...TRUST_GATED_PROJECT_CONTENT.directories];
		for (const configDirName of projectConfigDirNames()) {
			for (const name of names) {
				const path = join(currentDir, configDirName, name);
				if (yield* exists(path)) found.add(path);
			}
		}
		for (const name of TRUST_GATED_PROJECT_CONTENT.currentConfigDirFiles) {
			const path = join(currentDir, CONFIG_DIR_NAME, name);
			if (yield* exists(path)) found.add(path);
		}
		const claudeMcp = join(currentDir, CLAUDE_MCP_FILE);
		if ((yield* exists(claudeMcp)) && (yield* importsClaudeMcpConfig(agentDir))) found.add(claudeMcp);
	}
	for (const dir of yield* agentsSkillDirs(cwd)) {
		if (yield* exists(dir)) found.add(dir);
	}
	return [...found];
}

/**
 * The trust-gated content `cwd` holds for a session whose agent dir is `agentDir`. The agent dir is required: it decides
 * whether a root `.mcp.json` is loaded, so a probe must name the session's own, never the process default.
 */
export function listTrustGatedProjectContent(cwd: string, agentDir: string): string[] {
	return runReadingSync(trustGatedContent(cwd, agentDir));
}

export function listTrustGatedProjectContentAsync(cwd: string, agentDir: string): Promise<string[]> {
	return runAsync(trustGatedContent(cwd, agentDir));
}

/** The hooks file the hooks extension falls back to, in this build's config folder. */
export function projectHooksFallbackPath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, "hooks.json");
}

const CANONICAL_SEGMENT = /^(?!\.{1,2}$)[^/\\\0]+$/;

/**
 * Pure: could a file at `relativePath` (relative to any root) be trust-gated content for some session folder at or
 * below that root? True for anything strictly inside a config folder or inside an `.agents/skills` folder, at any
 * depth, compared case-insensitively. A path that is not canonical answers true.
 */
export function isTrustGatedPath(relativePath: string): boolean {
	const lower = canonicalLowerSegments(relativePath);
	if (lower === undefined) return true;
	const configDirs = new Set(projectConfigDirNames().map((name) => name.toLowerCase()));
	for (let index = 0; index < lower.length; index += 1) {
		if (configDirs.has(lower[index] ?? "") && index < lower.length - 1) return true;
		if (lower[index] === ".agents" && lower[index + 1] === "skills") return true;
	}
	return false;
}

function canonicalLowerSegments(relativePath: string): string[] | undefined {
	const segments = relativePath.split("/");
	if (relativePath.length === 0 || !segments.every((segment) => CANONICAL_SEGMENT.test(segment))) return undefined;
	return segments.map((segment) => segment.toLowerCase());
}

export type ProjectPathClass = "gated" | "loaded-untrusted" | "neither";

/**
 * `isTrustGatedPath` with one exception carved out first: the rules engine's project rule folders, which it reads
 * without a trust decision (instruction text, like AGENTS.md). Built from the rules engine's own list.
 */
export function classifyProjectPath(relativePath: string): ProjectPathClass {
	const lower = canonicalLowerSegments(relativePath);
	const gated = isTrustGatedPath(relativePath);
	if (lower === undefined) return gated ? "gated" : "neither";
	const name = lower[lower.length - 1] ?? "";
	const isRuleFile = RULE_FILE_EXTENSIONS.some((extension) => name.endsWith(extension.toLowerCase()));
	for (let index = 0; index + 2 < lower.length; index += 1) {
		const isRuleDir = PROJECT_RULE_SUBDIRS.some(
			([parentDir, subDir]) => parentDir.toLowerCase() === lower[index] && subDir.toLowerCase() === lower[index + 1],
		);
		if (!isRuleDir) continue;
		// A rule folder inside gated content (`<cfg>/extensions/.omo/rules/...`) is still gated content.
		const prefixGated = index > 0 && isTrustGatedPath([...lower.slice(0, index), "x"].join("/"));
		// And gated content nested inside a rule folder (`.omo/rules/sub/.pi/SYSTEM.md`) stays gated.
		const suffixGated = isTrustGatedPath(lower.slice(index + 2).join("/"));
		if (!prefixGated && !suffixGated && isRuleFile) return "loaded-untrusted";
		break;
	}
	return gated ? "gated" : "neither";
}
