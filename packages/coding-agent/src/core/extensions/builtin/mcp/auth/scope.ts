export interface AuthorizationScopeInput {
	/** Scopes a 403 insufficient_scope challenge asked for, persisted until the next successful authorization. */
	readonly stepUpScope?: string;
	readonly grantedScope?: string;
	/** `scope` of the server's last 401/403 challenge. */
	readonly challengeScope?: string;
	/** `oauth.scopes` from the server config. */
	readonly configuredScopes?: readonly string[];
	/** `scopes_supported` of the protected resource metadata. */
	readonly scopesSupported?: readonly string[];
	/** `scopes_supported` of the authorization server metadata (the `offline_access` step). */
	readonly authorizationServerScopes?: readonly string[];
	/** The client declares the `refresh_token` grant (the `offline_access` step). */
	readonly refreshTokenGrant?: boolean;
}

/** Space-separated union of scope strings, first occurrence first; `undefined` when empty. */
export function scopeUnion(...scopes: (string | readonly string[] | undefined)[]): string | undefined {
	const tokens = new Set<string>();
	for (const scope of scopes) {
		const list = typeof scope === "string" ? scope.split(/\s+/) : (scope ?? []);
		for (const token of list) if (token.length > 0) tokens.add(token);
	}
	return tokens.size === 0 ? undefined : [...tokens].join(" ");
}

/**
 * The only place that builds the `scope` of an authorization request (MCP spec 2026-07-28 Scope Selection Strategy
 * and Step-Up Authorization Flow). `undefined` sends no `scope` parameter.
 */
export function selectAuthorizationScope(input: AuthorizationScopeInput): string | undefined {
	return withOfflineAccess(requestedScope(input), input);
}

function requestedScope(input: AuthorizationScopeInput): string | undefined {
	if (input.stepUpScope !== undefined && input.stepUpScope.length > 0) {
		return scopeUnion(input.grantedScope, input.stepUpScope, input.challengeScope, input.configuredScopes);
	}
	// An explicit `oauth.scopes` is always requested and replaces the server's `scopes_supported` default.
	if (input.challengeScope !== undefined && input.challengeScope.length > 0) {
		return scopeUnion(input.challengeScope, input.configuredScopes);
	}
	return scopeUnion(input.configuredScopes) ?? scopeUnion(input.scopesSupported);
}

// MCP spec 2026-07-28 Refresh Tokens (MAY): without `offline_access` OpenID Connect style servers issue no refresh
// token. Only added to a scope that is being sent; the SDK then adds `prompt=consent`.
function withOfflineAccess(scope: string | undefined, input: AuthorizationScopeInput): string | undefined {
	if (scope === undefined || input.refreshTokenGrant !== true) return scope;
	if (!input.authorizationServerScopes?.includes("offline_access")) return scope;
	return scopeUnion(scope, "offline_access");
}
