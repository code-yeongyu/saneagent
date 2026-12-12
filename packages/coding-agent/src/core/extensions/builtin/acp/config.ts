import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "../../../../config.ts";
import { PROJECT_MCP_SAFE_BASE_NAMES } from "../mcp/project-env.ts";

/** How the client answers agent permission requests for one configured server. */
export type AcpPermissionMode = "auto-approve" | "reject";

/** Where a server was declared: global `~/.senpi/agent/acp.json` or trusted project `.senpi/acp.json`. */
export type AcpServerScope = "global" | "project";

/** One configured ACP agent server. */
export interface AcpServerConfig {
	readonly name: string;
	readonly scope: AcpServerScope;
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
	/** Project-local `acp.json` is honored only after the project is trusted (`ctx.isProjectTrusted()`). */
	readonly projectTrusted: boolean;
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

const SAFE_BASE_REFUSAL = "; a project acp.json may reference only the safe base variables";

export function loadAcpConfig(options: AcpConfigOptions): ResolvedAcpConfig {
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const globalPath = join(agentDir, "acp.json");
	const projectPath = join(options.cwd, CONFIG_DIR_NAME, "acp.json");
	const servers = new Map<string, AcpServerConfig>();
	const problems: string[] = [];
	const globalEntry = readServerEntry(globalPath, problems);
	if (globalEntry !== undefined) {
		for (const entry of globalEntry) {
			const server = parseServer(entry, "global", globalPath, env, problems);
			if (server !== undefined) servers.set(server.name, server);
		}
	}
	if (existsSync(projectPath)) {
		if (!options.projectTrusted) {
			const names = ignoredServerNames(projectPath);
			problems.push(
				`${projectPath}: project not trusted; ignoring ${names.length > 0 ? names.join(", ") : "its servers"}`,
			);
		} else {
			const projectEntry = readServerEntry(projectPath, problems);
			if (projectEntry !== undefined) {
				for (const entry of projectEntry) {
					const server = parseServer(entry, "project", projectPath, safeBaseView(env), problems);
					if (server !== undefined) servers.set(server.name, server);
				}
			}
		}
	}
	return { servers: [...servers.values()], problems };
}

/**
 * The child environment for one server, mirroring the MCP stdio posture: a global
 * server inherits only the safe base names, a project server inherits nothing and
 * receives exactly its configured `env`. Explicit entries always win.
 */
export function childEnvFor(
	server: AcpServerConfig,
	ambient: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const inherited: Record<string, string> = {};
	if (server.scope === "global") {
		for (const [key, value] of Object.entries(safeBaseView(ambient))) inherited[key] = value;
	}
	return { ...inherited, ...server.env };
}

/** The ambient environment restricted to the names a project declaration may read. */
function safeBaseView(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const name of PROJECT_MCP_SAFE_BASE_NAMES) {
		if (!Object.hasOwn(env, name)) continue;
		const value = env[name];
		if (value !== undefined) result[name] = value;
	}
	return result;
}

function readServerEntry(path: string, problems: string[]): readonly RawServerEntry[] | undefined {
	if (!existsSync(path)) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf-8"));
	} catch (error) {
		problems.push(`${path}: not valid JSON (${errorMessage(error)})`);
		return undefined;
	}
	return parseEnvelope(raw, path, problems);
}

function ignoredServerNames(path: string): string[] {
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
		if (typeof raw !== "object" || raw === null) return [];
		const servers = (raw as { servers?: unknown }).servers;
		if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return [];
		return Object.keys(servers);
	} catch {
		return [];
	}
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
		typeof value === "object" && value !== null ? { ...value, name } : { name },
	);
}

function parseServer(
	entry: RawServerEntry,
	scope: AcpServerScope,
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
		const refused = scope === "project" ? forbiddenProjectReferences(piece, env) : [];
		if (refused.length > 0) {
			problems.push(
				`${path}: server "${name}" command references ${refused.map((v) => `\${${v}}`).join(", ")}${SAFE_BASE_REFUSAL}`,
			);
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
		problems.push(
			`${path}: server "${name}" has invalid permission ${JSON.stringify(entry.permission)}; using "reject"`,
		);
	}
	const cwd = parseServerCwd(entry.cwd, scope, path, name, env, problems);
	if (cwd === null) return undefined;
	const modeId = typeof entry.mode === "string" ? entry.mode : undefined;
	const serverEnv = parseEnv(entry.env, path, name, env, scope, problems);
	if (serverEnv === "refused") return undefined;
	const timeoutMs =
		typeof entry.timeoutMs === "number" &&
		Number.isSafeInteger(entry.timeoutMs) &&
		entry.timeoutMs > 0 &&
		entry.timeoutMs <= 2_147_483_647
			? entry.timeoutMs
			: undefined;
	if (entry.timeoutMs !== undefined && timeoutMs === undefined) {
		problems.push(
			`${path}: server "${name}" has invalid timeoutMs ${JSON.stringify(entry.timeoutMs)}; must be an integer between 1 and 2147483647, falling back to the default`,
		);
	}
	const enabled = entry.enabled === undefined || entry.enabled === true;
	if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
		problems.push(
			`${path}: server "${name}" has invalid enabled ${JSON.stringify(entry.enabled)}; treating the server as disabled`,
		);
	}
	return {
		name,
		scope,
		command,
		cwd,
		modeId,
		timeoutMs,
		env: serverEnv === "invalid" ? undefined : serverEnv,
		permission,
		enabled,
	};
}

/** `cwd` gets the same scoped interpolation and project-reference policy as `command`. */
function parseServerCwd(
	value: unknown,
	scope: AcpServerScope,
	path: string,
	name: string,
	env: Record<string, string | undefined>,
	problems: string[],
): string | undefined | null {
	if (typeof value !== "string") return undefined;
	if (scope === "project") {
		const refused = forbiddenProjectReferences(value, env);
		if (refused.length > 0) {
			problems.push(
				`${path}: server "${name}" cwd references ${refused.map((v) => `\${${v}}`).join(", ")}${SAFE_BASE_REFUSAL}`,
			);
			return null;
		}
	}
	const interpolated = interpolate(value, env);
	if (interpolated === undefined) {
		problems.push(`${path}: server "${name}" cwd contains a forbidden "!" value`);
		return null;
	}
	return interpolated;
}

function parseEnv(
	value: unknown,
	path: string,
	name: string,
	env: Record<string, string | undefined>,
	scope: AcpServerScope,
	problems: string[],
): Readonly<Record<string, string>> | "invalid" | "refused" | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		problems.push(`${path}: server "${name}" env must be an object of strings`);
		return "invalid";
	}
	const result: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value)) {
		if (typeof raw !== "string") {
			problems.push(`${path}: server "${name}" env value for "${key}" must be a string`);
			continue;
		}
		if (scope === "project") {
			const refused = forbiddenProjectReferences(raw, env);
			if (refused.length > 0) {
				problems.push(
					`${path}: server "${name}" env value for "${key}" references ${refused.map((v) => `\${${v}}`).join(", ")}${SAFE_BASE_REFUSAL}`,
				);
				return "refused";
			}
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

/** Variable names a project-scope value references that the safe base does not carry. */
function forbiddenProjectReferences(value: string, safeEnv: Record<string, string | undefined>): string[] {
	const names: string[] = [];
	for (const match of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
		const name = match[1];
		// Own properties only: inherited members such as "toString" are not variables.
		if (!Object.hasOwn(safeEnv, name) || safeEnv[name] === undefined) names.push(name);
	}
	return names;
}

/**
 * `${VAR}` interpolation of own env properties only; a whole value starting with `!` marks a
 * never-executed entry and is refused, matching the MCP config posture. A name the env object
 * does not own (e.g. an inherited `toString`) interpolates to the empty string, never its value.
 */
function interpolate(value: string, env: Record<string, string | undefined>): string | undefined {
	if (value.startsWith("!")) return undefined;
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) =>
		Object.hasOwn(env, name) ? (env[name] ?? "") : "",
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
