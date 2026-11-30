import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { McpServerDeclaredConfig } from "../config-schema.ts";
import type { McpLogger } from "../log.ts";
import { fingerprintSecret } from "../log.ts";
import { McpOAuthProvider } from "./oauth-provider.ts";
import { type McpRefreshManager, refreshManagerFor } from "./oauth-refresh.ts";
import { McpTokenStore } from "./token-store.ts";

export type ServerAuthMode = "none" | "bearer" | "oauth";

// Placeholder loopback redirect for background (non-interactive) connects; the
// real callback URL is supplied by /mcp auth. Never actually dereferenced.
const BACKGROUND_REDIRECT = "http://127.0.0.1:0/callback";

export interface ServerAuthDeps {
	serverName: string;
	config: McpServerDeclaredConfig;
	agentDir?: string;
	env?: Record<string, string | undefined>;
	logger?: McpLogger;
	redirectUrl?: string | URL;
	onRedirect?: (url: URL) => void | Promise<void>;
}

export interface ServerAuthPlan {
	mode: ServerAuthMode;
	provider?: McpOAuthProvider;
	refresh?: McpRefreshManager;
}

// OAuth autodetect (#158): headers or an explicit non-oauth `auth` disable it so
// API-key servers never trigger DCR/discovery.
export function resolveAuthMode(config: McpServerDeclaredConfig): ServerAuthMode {
	if (config.auth === "oauth") return "oauth";
	if (config.auth === false) return "none";
	if (config.auth === "bearer" || config.bearerTokenEnv !== undefined) return "bearer";
	if (config.headers !== undefined && Object.keys(config.headers).length > 0) return "none";
	if (config.type === "http" && typeof config.url === "string" && config.url.length > 0) return "oauth";
	return "none";
}

export function resolveServerAuth(deps: ServerAuthDeps): ServerAuthPlan {
	const mode = resolveAuthMode(deps.config);
	if (mode !== "oauth") return { mode };
	const serverUrl = deps.config.url ?? "";
	const store = new McpTokenStore({ agentDir: deps.agentDir, serverName: deps.serverName, serverUrl });
	const provider = new McpOAuthProvider({
		serverName: deps.serverName,
		serverUrl,
		store,
		// A redirect URL must be present so the SDK selects the authorization-code
		// flow and raises UnauthorizedError (-> needs_auth) on a token-less connect,
		// rather than falling through to a client_credentials token request.
		redirectUrl: deps.redirectUrl ?? BACKGROUND_REDIRECT,
		// Only a caller that names its redirect sends an authorize request; background connects and refresh keep
		// the stored registration so an existing sign-in keeps refreshing (senpi#6327).
		requireRegisteredRedirect: deps.redirectUrl !== undefined,
		scopes: deps.config.oauth?.scopes,
		clientCredentials: deps.config.oauth?.flow === "client_credentials",
		clientId: deps.config.oauth?.clientId,
		clientMetadataUrl: deps.config.oauth?.clientMetadataUrl,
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
