import type { McpServerConfig, McpServerDeclaration, McpServerDeclaredConfig, RawConfig } from "./config-schema.ts";
import { MCP_STARTUP_RACE_MS } from "./startup-race.ts";

type LiteralDeclaration = Omit<McpServerDeclaration, "args" | "env" | "headers"> & {
	args?: string[];
	env?: Record<string, string>;
	headers?: Record<string, string>;
};

type RawEntry = Record<string, unknown>;

/**
 * Rewrites pi's server keys into senpi's (the D-55 table in docs/mcp.md). Values with no senpi equivalent are dropped
 * with a diagnostic; a value of the wrong type is carried into the senpi field so the schema check names it.
 */
export function applyPiServerAliases(name: string, raw: RawEntry): { server: RawEntry; diagnostics: string[] } {
	const at = (key: string) => `mcpServers.${name}.${key}`;
	const diagnostics: string[] = [];
	const { timeout, toolExposure, ...server } = raw;
	if (timeout !== undefined) {
		if (server.requestTimeoutMs !== undefined) diagnostics.push(`${at("timeout")}: ignored; requestTimeoutMs is set`);
		else server.requestTimeoutMs = typeof timeout === "number" ? timeout * 1000 : timeout;
	}
	if (server.type === "streamable-http") server.type = "http";
	if (server.exposure === "deferred") server.exposure = "search";
	if (server.exposure === "codemode" || server.exposure === "hidden") {
		diagnostics.push(`${at("exposure")}: "${server.exposure}" has no senpi equivalent; using the default (auto)`);
		delete server.exposure;
	}
	if (toolExposure !== undefined) diagnostics.push(`${at("toolExposure")}: no senpi equivalent; ignored`);
	if (typeof server.auth === "object" && server.auth !== null) {
		diagnostics.push(`${at("auth")}: provider sign-in has no senpi equivalent; ignored`);
		delete server.auth;
	}
	if (typeof server.oauth === "object" && server.oauth !== null && "scope" in server.oauth) {
		const { scope, ...oauth } = server.oauth as RawEntry;
		if (oauth.scopes !== undefined) diagnostics.push(`${at("oauth.scope")}: ignored; oauth.scopes is set`);
		else oauth.scopes = typeof scope === "string" ? scope.split(/\s+/).filter((part) => part.length > 0) : scope;
		server.oauth = oauth;
	}
	return { server, diagnostics };
}

/** A declaration of plain strings normalizes to a resolved snapshot; one holding references stays declared. */
export function normalizeServer(server: LiteralDeclaration): McpServerConfig;
export function normalizeServer(server: NonNullable<RawConfig["mcpServers"]>[string]): McpServerDeclaredConfig;
export function normalizeServer(server: NonNullable<RawConfig["mcpServers"]>[string]): McpServerDeclaredConfig {
	// `sse` entries never reach here: the loader resolves them to state "invalid" (X-7).
	const type = server.type === "sse" || server.type === undefined ? (server.url ? "http" : "stdio") : server.type;
	return {
		args: server.args ?? [],
		connectTimeoutMs: server.connectTimeoutMs ?? 15_000,
		enabled: server.enabled ?? true,
		exposure: server.exposure ?? "auto",
		idleTimeoutMin: server.idleTimeoutMin ?? 10,
		lifecycle: server.lifecycle ?? "lazy",
		logLevel: server.logLevel ?? "info",
		requestTimeoutMs: server.requestTimeoutMs ?? 60_000,
		startupTimeoutMs: server.startupTimeoutMs ?? MCP_STARTUP_RACE_MS,
		...server,
		type,
	};
}
