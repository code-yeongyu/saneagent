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

const AGENT_DIR_ONLY_ENV_SUFFIX = "CONTEXT_FILES_AGENT_DIR_ONLY";
const STOP_AT_ENV_SUFFIX = "CONTEXT_FILES_STOP_AT";

/** Compares directories by their real path, ignoring case where the filesystem does (Windows). */
export function instructionPathKey(path: string): string {
	return instructionKeyOf(canonicalizePath(resolvePath(path)));
}

/** The key of a path that is already real: lowercased where the filesystem ignores case (Windows). */
export function instructionKeyOf(real: string): string {
	return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * The last directory an upward walk reads, as the environment (over the settings) names it, resolved against the agent
 * dir but not yet real; undefined when none is named. `resolveInstructionScope` keys it with `instructionPathKey`.
 */
export function configuredInstructionStopAt(input: {
	settings?: InstructionScopeSettings;
	agentDir: string;
	env?: NodeJS.ProcessEnv;
}): string | undefined {
	const envStopAt = envValue(STOP_AT_ENV_SUFFIX, input.env ?? process.env)?.trim();
	const configured = envStopAt ? envStopAt : input.settings?.stopAt?.trim();
	return configured ? resolvePath(configured, input.agentDir) : undefined;
}

function envFlag(value: string | undefined): boolean | undefined {
	switch (value?.trim().toLowerCase()) {
		case "1":
		case "true":
		case "yes":
		case "on":
			return true;
		case "0":
		case "false":
		case "no":
		case "off":
			return false;
		default:
			return undefined;
	}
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
	const stopAt = configuredInstructionStopAt({ ...input, env });
	const homeDir = input.homeDir ?? homedir();
	return {
		agentDirOnly,
		...(stopAt === undefined ? {} : { stopAt: instructionPathKey(stopAt) }),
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
