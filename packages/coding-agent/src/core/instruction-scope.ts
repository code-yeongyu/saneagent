import { homedir } from "node:os";
import { canonicalizePath, resolvePath } from "../utils/paths.ts";
import { envValue } from "./brand.ts";

/**
 * Where a session's instruction files may come from (omo#15455). Every loader that reads instruction
 * files from disk (the context-file loader, the rules extension, nested AGENTS.md directory context)
 * reads this one value, so a switch closes every path at once instead of one loader at a time.
 */
export interface InstructionScopeSettings {
	/**
	 * Instructions come from the agent directory only: no file from the home directory reaches the
	 * session (the rules extension's user-home sources, the home directory's own AGENTS.md / CLAUDE.md),
	 * and an upward walk that starts inside the home directory stops below it.
	 */
	agentDirOnly?: boolean;
	/**
	 * The last directory an upward walk reads (inclusive): its own file loads, nothing above it does.
	 * A walk that starts outside it never reaches it and is unaffected. `~` expands; a relative path
	 * resolves against the agent dir.
	 */
	stopAt?: string;
}

export interface InstructionScope {
	readonly agentDirOnly: boolean;
	/** Canonical (realpath) form, or undefined when unset. */
	readonly stopAt?: string;
	readonly homeDir: string;
}

/** What one directory of an upward walk does: read it and go on, read it and stop, or stop before it. */
export type InstructionWalkStep = "continue" | "last" | "stop";

export const AGENT_DIR_ONLY_ENV_SUFFIX = "CONTEXT_FILES_AGENT_DIR_ONLY";
export const STOP_AT_ENV_SUFFIX = "CONTEXT_FILES_STOP_AT";

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

/** Compares directories by their real path, ignoring case where the filesystem does (Windows). */
export function instructionPathKey(path: string): string {
	const real = canonicalizePath(resolvePath(path));
	return process.platform === "win32" ? real.toLowerCase() : real;
}

function envFlag(value: string | undefined): boolean | undefined {
	const normalized = value?.trim().toLowerCase();
	if (normalized === undefined || normalized === "") return undefined;
	if (TRUE_VALUES.has(normalized)) return true;
	if (FALSE_VALUES.has(normalized)) return false;
	return undefined;
}

/**
 * Resolves the scope from the environment (`<PREFIX>_CONTEXT_FILES_AGENT_DIR_ONLY`,
 * `<PREFIX>_CONTEXT_FILES_STOP_AT`; a set value wins) and then the user's own settings. Callers pass
 * the user layer only: a project's settings never narrow or widen where the user's instructions come from.
 */
export function resolveInstructionScope(input: {
	settings?: InstructionScopeSettings;
	agentDir: string;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
}): InstructionScope {
	const env = input.env ?? process.env;
	const agentDirOnly = envFlag(envValue(AGENT_DIR_ONLY_ENV_SUFFIX, env)) ?? input.settings?.agentDirOnly === true;
	const envStopAt = envValue(STOP_AT_ENV_SUFFIX, env)?.trim();
	const configuredStopAt = envStopAt ? envStopAt : input.settings?.stopAt?.trim();
	const homeDir = input.homeDir ?? homedir();
	return {
		agentDirOnly,
		...(configuredStopAt ? { stopAt: instructionPathKey(resolvePath(configuredStopAt, input.agentDir)) } : {}),
		homeDir,
	};
}

/** Today's behaviour: every walk reaches the filesystem root and the home directory is read like any other. */
export function defaultInstructionScope(homeDir: string = homedir()): InstructionScope {
	return { agentDirOnly: false, homeDir };
}

/**
 * The step function every upward walk applies to each directory it is about to read. With
 * `agentDirOnly` the home directory is never read, so a walk from inside it stops below it; with
 * `stopAt` the boundary directory is the last one read.
 */
export function instructionWalkStep(scope: InstructionScope): (dir: string) => InstructionWalkStep {
	if (!scope.agentDirOnly && scope.stopAt === undefined) return () => "continue";
	const homeKey = instructionPathKey(scope.homeDir);
	return (dir) => {
		const key = instructionPathKey(dir);
		if (scope.agentDirOnly && key === homeKey) return "stop";
		return key === scope.stopAt ? "last" : "continue";
	};
}
