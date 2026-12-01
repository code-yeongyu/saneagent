import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../../../config.ts";

/** How the client answers agent permission requests for one configured server. */
export type AcpPermissionMode = "auto-approve" | "reject";

/** One configured ACP agent server. */
export interface AcpServerConfig {
	readonly name: string;
	readonly command: readonly string[];
	readonly cwd?: string;
	readonly modeId?: string;
	readonly timeoutMs?: number;
	readonly env?: Readonly<Record<string, string>>;
	readonly permission: AcpPermissionMode;
	readonly enabled: boolean;
	readonly problem?: string;
}

export interface ResolvedAcpConfig {
	readonly servers: readonly AcpServerConfig[];
	readonly problems: readonly string[];
}

interface AcpConfigOptions {
	readonly agentDir?: string;
	readonly cwd: string;
	readonly env?: Record<string, string | undefined>;
}

interface RawServerEntry {
	name?: unknown;
	command?: unknown;
	args?: unknown;
	cwd?: unknown;
	mode?: unknown;
	env?: unknown;
	timeoutMs?: unknown;
	permission?: unknown;
	enabled?: unknown;
}

const VALID_PERMISSION_MODES: readonly AcpPermissionMode[] = ["auto-approve", "reject"];

export function loadAcpConfig(options: AcpConfigOptions): ResolvedAcpConfig {
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const paths = [join(agentDir, "acp.json"), join(options.cwd, CONFIG_DIR_NAME, "acp.json")];
	const servers = new Map<string, AcpServerConfig>();
	const problems: string[] = [];
	for (const path of paths) {
		if (!existsSync(path)) continue;
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			problems.push(`${path}: not valid JSON (${errorMessage(error)})`);
			continue;
		}
		const entries = parseEnvelope(raw, path, problems);
		for (const entry of entries) {
			const server = parseServer(entry, path, env, problems);
			if (server !== undefined) servers.set(server.name, server);
		}
	}
	return { servers: [...servers.values()], problems };
}

function parseEnvelope(raw: unknown, path: string, problems: string[]): readonly RawServerEntry[] {
	if (typeof raw !== "object" || raw === null) {
		problems.push(`${path}: expected an object`);
		return [];
	}
	const servers = (raw as { servers?: unknown }).servers;
	if (servers === undefined) {
		problems.push(`${path}: missing "servers" object`);
		return [];
	}
	if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
		problems.push(`${path}: "servers" must be an object`);
		return [];
	}
	return Object.entries(servers).map(([name, value]) =>
		typeof value === "object" && value !== null ? { name, ...value } : { name },
	);
}

function parseServer(
	entry: RawServerEntry,
	path: string,
	env: Record<string, string | undefined>,
	problems: string[],
): AcpServerConfig | undefined {
	const name = typeof entry.name === "string" ? entry.name.trim() : "";
	if (name.length === 0) {
		problems.push(`${path}: server entry without a name`);
		return undefined;
	}
	const commandArray = Array.isArray(entry.command) ? entry.command : [entry.command];
	const command: string[] = [];
	for (const piece of commandArray) {
		if (typeof piece !== "string" || piece.length === 0) {
			problems.push(`${path}: server "${name}" needs a non-empty string command`);
			return undefined;
		}
		const interpolated = interpolate(piece, env);
		if (interpolated === undefined) {
			problems.push(`${path}: server "${name}" command contains a forbidden "!" value`);
			return undefined;
		}
		command.push(interpolated);
	}
	if (command.length === 0) {
		problems.push(`${path}: server "${name}" needs a command`);
		return undefined;
	}
	const permission =
		entry.permission !== undefined &&
		typeof entry.permission === "string" &&
		(VALID_PERMISSION_MODES as readonly string[]).includes(entry.permission)
			? (entry.permission as AcpPermissionMode)
			: "reject";
	if (entry.permission !== undefined && permission === "reject" && entry.permission !== "reject") {
		problems.push(`${path}: server "${name}" has invalid permission "${String(entry.permission)}"; using "reject"`);
	}
	const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
	const modeId = typeof entry.mode === "string" ? entry.mode : undefined;
	const serverEnv = parseEnv(entry.env, path, name, env, problems);
	const timeoutMs = typeof entry.timeoutMs === "number" && entry.timeoutMs > 0 ? entry.timeoutMs : undefined;
	const enabled = entry.enabled !== false;
	return { name, command, cwd, modeId, timeoutMs, env: serverEnv, permission, enabled };
}

function parseEnv(
	value: unknown,
	path: string,
	name: string,
	env: Record<string, string | undefined>,
	problems: string[],
): Readonly<Record<string, string>> | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		problems.push(`${path}: server "${name}" env must be an object of strings`);
		return undefined;
	}
	const result: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw !== "string") {
			problems.push(`${path}: server "${name}" env value for "${key}" must be a string`);
			continue;
		}
		const interpolated = interpolate(raw, env);
		if (interpolated === undefined) {
			problems.push(`${path}: server "${name}" env value for "${key}" contains a forbidden "!" value`);
			continue;
		}
		result[key] = interpolated;
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * `${VAR}` interpolation only; a whole value starting with `!` marks a
 * never-executed entry and is refused, matching the MCP config posture.
 */
function interpolate(value: string, env: Record<string, string | undefined>): string | undefined {
	if (value.startsWith("!")) return undefined;
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => env[name] ?? "");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
