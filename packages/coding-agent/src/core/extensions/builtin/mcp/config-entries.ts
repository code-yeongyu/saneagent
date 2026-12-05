import type { TLocalizedValidationError } from "typebox/error";
import { isLoopbackCallbackUrl } from "./auth/auth-start-listener.ts";
import { trustedMetadataUrl } from "./auth/discovery.ts";
import { McpConfigValidationError } from "./config-error.ts";
import { interpolateValue } from "./config-interpolation.ts";
import { applyPiServerAliases } from "./config-normalize.ts";
import {
	getServerEndpointValidationError,
	getSettingValidationError,
	MCP_OAUTH_KEYS,
	MCP_SSE_UNSUPPORTED_PROBLEM,
	type McpServerSource,
	MCP_OVERRIDE_KEYS,
	MCP_SERVER_KEYS,
	MCP_SETTINGS_KEYS,
	type RawConfig,
	validateServer,
} from "./config-schema.ts";
import { inheritMcpSharingScope } from "./sharing-policy.ts";

type RawServer = NonNullable<RawConfig["mcpServers"]>[string];
type RawSettings = NonNullable<RawConfig["settings"]>;
type Raw = Record<string, unknown>;

export type McpServerOverride = Pick<
	RawServer,
	"enabled" | "exposure" | "directTools" | "includeTools" | "excludeTools"
>;

export type ParsedMcpEntry =
	| { readonly kind: "server"; readonly server: RawServer }
	| { readonly kind: "override"; readonly fields: McpServerOverride }
	| { readonly kind: "invalid"; readonly problem: string }
	| { readonly kind: "ignored-override"; readonly problem: string };

export interface ParsedMcpConfigFile {
	readonly settings: RawSettings;
	readonly entries: Readonly<Record<string, ParsedMcpEntry>>;
	/** Ignored fields and settings; an invalid entry's problem is reported by the loader, not here. */
	readonly diagnostics: readonly string[];
}

const TOP_LEVEL_KEYS = new Set(["settings", "mcpServers"]);

interface ParseOptions {
	/** Project and Claude-import files may hold override entries and must not hold literal secrets. */
	readonly source: McpServerSource;
	readonly env?: Record<string, string | undefined>;
}

/**
 * One file, validated entry by entry (D-54): only a file that is not an object, or whose `settings`/`mcpServers` is
 * not an object, throws. `env` is undefined for the shape-only pass that runs before trust and interpolation.
 */
export function parseMcpConfigFile(raw: unknown, options: ParseOptions): ParsedMcpConfigFile | undefined {
	if (raw === undefined) return undefined;
	const file = expectObject(raw, "$");
	const diagnostics: string[] = [];
	for (const key of Object.keys(file)) if (!TOP_LEVEL_KEYS.has(key)) diagnostics.push(`${key}: unknown field ignored`);
	const settings = parseSettings(
		file.settings === undefined ? {} : expectObject(file.settings, "settings"),
		diagnostics,
	);
	const servers = file.mcpServers === undefined ? {} : expectObject(file.mcpServers, "mcpServers");
	const entries: Record<string, ParsedMcpEntry> = {};
	for (const [name, entry] of Object.entries(servers)) {
		entries[name] = parseEntry(name, entry, options, diagnostics);
	}
	return { settings, entries, diagnostics };
}

function expectObject(value: unknown, path: string): Raw {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Raw;
	throw new McpConfigValidationError(`Invalid MCP config at ${path}: Expected object`);
}

function parseSettings(raw: Raw, diagnostics: string[]): RawSettings {
	const settings: Raw = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!MCP_SETTINGS_KEYS.has(key)) {
			diagnostics.push(`settings.${key}: unknown field ignored`);
			continue;
		}
		const error = getSettingValidationError(key, value);
		if (error === undefined) settings[key] = value;
		else diagnostics.push(`settings.${key}: ${error}; using the default`);
	}
	return settings as RawSettings;
}

function parseEntry(name: string, raw: unknown, options: ParseOptions, diagnostics: string[]): ParsedMcpEntry {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { kind: "invalid", problem: `mcpServers.${name}: Expected object` };
	}
	const aliased = applyPiServerAliases(name, raw as Raw);
	diagnostics.push(...aliased.diagnostics);
	const server = withoutUnknownKeys(name, aliased.server, diagnostics);
	if (
		options.source !== "global" &&
		server.command === undefined &&
		server.url === undefined &&
		server.type === undefined
	) {
		return parseOverride(name, server);
	}
	if (!validateServer.Check(server)) {
		const error = Array.from(validateServer.Errors(server))[0];
		return {
			kind: "invalid",
			problem: `mcpServers.${name}.${formatErrorPath(error)}: ${error?.message ?? "invalid"}`,
		};
	}
	const secretProblem = literalSecretProblem(server as RawServer, options.source);
	if (secretProblem !== undefined) return { kind: "invalid", problem: `mcpServers.${name}.${secretProblem}` };
	if (options.env === undefined) return { kind: "server", server: server as RawServer };
	return resolveServer(name, server as RawServer, options.env);
}

function withoutUnknownKeys(name: string, raw: Raw, diagnostics: string[]): Raw {
	const server: Raw = {};
	for (const [key, value] of Object.entries(raw)) {
		if (MCP_SERVER_KEYS.has(key)) server[key] = value;
		else diagnostics.push(`mcpServers.${name}.${key}: unknown field ignored`);
	}
	if (typeof server.oauth === "object" && server.oauth !== null && !Array.isArray(server.oauth)) {
		const oauth: Raw = {};
		for (const [key, value] of Object.entries(server.oauth)) {
			if (MCP_OAUTH_KEYS.has(key)) oauth[key] = value;
			else diagnostics.push(`mcpServers.${name}.oauth.${key}: unknown field ignored`);
		}
		server.oauth = oauth;
	}
	return server;
}

function parseOverride(name: string, server: Raw): ParsedMcpEntry {
	const extra = Object.keys(server).filter((key) => !MCP_OVERRIDE_KEYS.has(key));
	if (extra.length > 0) {
		return {
			kind: "ignored-override",
			problem: `mcpServers.${name}: an entry without command, url or type only overrides ${[...MCP_OVERRIDE_KEYS].join(", ")}; it also sets ${extra.join(", ")}`,
		};
	}
	if (!validateServer.Check(server)) {
		const error = Array.from(validateServer.Errors(server))[0];
		return {
			kind: "ignored-override",
			problem: `mcpServers.${name}.${formatErrorPath(error)}: ${error?.message ?? "invalid"}`,
		};
	}
	return { kind: "override", fields: server as McpServerOverride };
}

function resolveServer(name: string, server: RawServer, env: Record<string, string | undefined>): ParsedMcpEntry {
	let resolved: RawServer;
	try {
		resolved = interpolateValue(server, `mcp.mcpServers.${name}`, env) as RawServer;
	} catch (error) {
		if (error instanceof McpConfigValidationError) return { kind: "invalid", problem: error.message };
		throw error;
	}
	inheritMcpSharingScope(server, resolved);
	const problem = connectionProblem(resolved);
	if (problem !== undefined) return { kind: "invalid", problem };
	const endpointError = getServerEndpointValidationError({ mcpServers: { [name]: resolved } });
	return endpointError === undefined
		? { kind: "server", server: resolved }
		: { kind: "invalid", problem: endpointError };
}

/** A repository file (project, Claude import) must not carry a secret: checked on the value as written. */
function literalSecretProblem(server: RawServer, source: McpServerSource): string | undefined {
	const secret = server.oauth?.clientSecret;
	if (source === "global" || typeof secret !== "string" || secret.includes("${")) return undefined;
	return `oauth.clientSecret is a literal secret in a ${source} config; use {"$env": "NAME"} or {"$file": "path"}`;
}

/** Why a resolved entry can never connect, or undefined. */
function connectionProblem(server: RawServer): string | undefined {
	if (server.type === "sse") return MCP_SSE_UNSUPPORTED_PROBLEM;
	const callbackUrl = server.oauth?.callbackUrl;
	if (typeof callbackUrl === "string" && !isLoopbackCallbackUrl(callbackUrl)) {
		return "oauth.callbackUrl must be an http URI on localhost, 127.0.0.1 or [::1]";
	}
	const metadataUrl = server.oauth?.authServerMetadataUrl;
	if (typeof metadataUrl === "string" && !trustedMetadataUrl(metadataUrl)) {
		return "oauth.authServerMetadataUrl must be https, or http on localhost, 127.0.0.1 or [::1]";
	}
	return undefined;
}

function formatErrorPath(error: TLocalizedValidationError | undefined): string {
	const trimmed = error?.instancePath.replace(/^\//, "") ?? "";
	return trimmed.length === 0
		? "$"
		: trimmed
				.split("/")
				.map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))
				.join(".");
}
