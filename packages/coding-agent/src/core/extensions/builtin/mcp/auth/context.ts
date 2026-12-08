import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { McpServerDeclaredConfig } from "../config-schema.ts";
import type { McpLogger } from "../log.ts";
import { fingerprintSecret } from "../log.ts";
import { McpOAuthProvider } from "./oauth-provider.ts";
import { type McpRefreshManager, refreshManagerFor } from "./oauth-refresh.ts";
import { McpTokenStore } from "./token-store.ts";

export type ServerAuthMode = "none" | "bearer" | "oauth";

export interface ServerAuthDeps {
	serverName: string;
	config: McpServerDeclaredConfig;
	agentDir?: string;
	env?: Record<string, string | undefined>;
	logger?: McpLogger;
	redirectUrl?: string | URL;
	onRedirect?: (url: URL) => void | Promise<void>;
	/** A sign-in command (`/mcp auth*`, logout): the provider may register a client and authorize. */
	signIn?: boolean;
}

export interface ServerAuthPlan {
	mode: ServerAuthMode;
	provider?: McpOAuthProvider;
	refresh?: McpRefreshManager;
}

// OAuth autodetect (#158): an Authorization header, a bearer token or an explicit non-oauth `auth` disable it so
// API-key servers never trigger DCR/discovery. Any other header (a tenant, a version) leaves OAuth on.
export function resolveAuthMode(config: McpServerDeclaredConfig): ServerAuthMode {
	if (config.auth === "oauth") return "oauth";
	if (config.auth === false) return "none";
	if (config.auth === "bearer" || config.bearerTokenEnv !== undefined) return "bearer";
	if (Object.keys(config.headers ?? {}).some((name) => name.toLowerCase() === "authorization")) return "none";
	if (config.type === "http" && typeof config.url === "string" && config.url.length > 0) return "oauth";
	return "none";
}

export function resolveServerAuth(deps: ServerAuthDeps): ServerAuthPlan {
	const mode = resolveAuthMode(deps.config);
	if (mode !== "oauth") return { mode };
	const serverUrl = deps.config.url ?? "";
	const clientSecret = deps.config.oauth?.clientSecret;
	const store = new McpTokenStore({ agentDir: deps.agentDir, serverName: deps.serverName, serverUrl });
	const provider = new McpOAuthProvider({
		serverName: deps.serverName,
		serverUrl,
		store,
		redirectUrl: deps.redirectUrl,
		// Only sign-in commands register or authorize; every other provider refreshes an existing grant (D-11).
		refreshOnly: deps.redirectUrl === undefined && deps.signIn !== true,
		// Only a caller that names its redirect sends an authorize request; background connects and refresh keep
		// the stored registration so an existing sign-in keeps refreshing (senpi#6327).
		requireRegisteredRedirect: deps.redirectUrl !== undefined,
		scopes: deps.config.oauth?.scopes,
		clientCredentials: deps.config.oauth?.flow === "client_credentials",
		clientId: deps.config.oauth?.clientId,
		// A reference object is resolved by the connection generation or the auth command before it gets here.
		clientSecret: typeof clientSecret === "string" ? clientSecret : undefined,
		clientMetadataUrl: deps.config.oauth?.clientMetadataUrl,
		authServerMetadataUrl: deps.config.oauth?.authServerMetadataUrl,
		clientRegistration: deps.config.oauth?.clientRegistration,
		clientName: deps.config.oauth?.clientName,
		logger: deps.logger,
		onRedirect: deps.onRedirect,
	});
	return { mode, provider, refresh: refreshManagerFor(provider) };
}

const LITERAL_SECRET = /(?:bearer\s+\S|sk-[a-z0-9]|[a-z0-9]{24,})/i;

// Warn (never block) when a plaintext token is embedded in headers instead of a
// ${VAR} reference. Emits fingerprints only, never the raw value.
export function detectLiteralBearerWarnings(serverName: string, config: McpServerDeclaredConfig): string[] {
	const warnings: string[] = [];
	for (const [header, value] of Object.entries(config.headers ?? {})) {
		if (typeof value !== "string" || value.includes("${")) continue;
		if (LITERAL_SECRET.test(value)) {
			warnings.push(
				`MCP server ${serverName} header '${header}' appears to contain a literal secret (fp ${fingerprintSecret(value)}); use \${ENV_VAR} so the token stays out of the config file.`,
			);
		}
	}
	const secret = config.oauth?.clientSecret;
	if (typeof secret === "string" && !secret.includes("${")) {
		warnings.push(
			`MCP server ${serverName} oauth.clientSecret is a literal secret (fp ${fingerprintSecret(secret)}); use {"$env": "NAME"} or {"$file": "path"} so it stays out of the config file.`,
		);
	}
	return warnings;
}

// D-17: McpRefreshManager is the only sender of grant_type=refresh_token. The SDK transport sees the sign-in without
// its refresh token, so its own auth() can never refresh outside the token-store lock.
export function withoutRefreshToken(provider: McpOAuthProvider): OAuthClientProvider {
	return new Proxy(provider, {
		get(target, key) {
			if (key === "tokens") {
				return () => {
					const tokens = target.tokens();
					if (tokens === undefined) return undefined;
					const { refresh_token: _withheld, ...rest } = tokens;
					return rest;
				};
			}
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
