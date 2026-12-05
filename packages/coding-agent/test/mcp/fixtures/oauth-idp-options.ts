// Command-line options of the fixture identity provider (oauth-idp.ts argv).
export interface IdpOptions {
	noS256: boolean;
	rotateRefresh: boolean;
	cimd: boolean;
	oidcOnly: boolean;
	expireAccessSec: number;
	/** Send `null` / `""` for optional token and registration fields, as some servers do. */
	nullOptionalFields: boolean;
	/** RFC 9207 `iss` on the authorization response: omitted, this issuer, or another issuer. */
	iss: "omit" | "match" | "mismatch";
	/** Advertise `authorization_response_iss_parameter_supported` in the server metadata. */
	issSupported: boolean;
	/**
	 * Reject an authorize request whose `redirect_uri` is not one the client registered, byte for byte, as
	 * exact-matching authorization servers (django-oauth-toolkit, Neon) do (senpi#6327).
	 */
	strictRedirectUris: boolean;
	readonly refreshScope?: string;
	readonly omitRefreshScope: boolean;
	/**
	 * `--require-client-secret-basic=id:secret` or `--require-client-secret-post=id:secret`: the token endpoint answers
	 * 401 invalid_client unless the client authenticates that way, and the metadata lists only that method.
	 */
	readonly clientSecret?: {
		readonly method: "client_secret_basic" | "client_secret_post";
		readonly id: string;
		readonly secret: string;
	};
	/** `--as-scopes=a,b`: replaces the authorization server metadata `scopes_supported`. */
	readonly asScopes?: string[];
	/** No discovery documents: every /.well-known path answers 404 and the 401 names no resource metadata. */
	readonly noDiscovery: boolean;
	/** `--token-error=<code>[:status]`: every refresh-token request is refused with this OAuth error (default status 400). */
	readonly tokenError?: { readonly code: string; readonly status: number };
	/** `--no-expires-in`: token responses carry no `expires_in`, so only a 401 shows a token is no longer valid. */
	readonly noExpiresIn: boolean;
	/** `resource` of the protected resource metadata; `origin` is this fixture's origin without a trailing slash. */
	readonly prmResource?: string;
	/** Serve the protected resource metadata only at this path and name it in the 401 challenge. */
	readonly prmPath?: string;
	/** Answer 404 on both well-known protected resource metadata paths. */
	readonly noWellKnown: boolean;
	/** Answer every protected resource metadata URL with this status. */
	readonly prmStatus?: number;
	/** `scopes_supported` of the protected resource metadata. */
	readonly prmScopes?: string[];
	/** `scope` of the MCP endpoint's 401 challenge. */
	readonly challengeScope?: string;
	/** Authorize, token and refresh requests whose `resource` differs refuse with `invalid_target`; `origin` as above. */
	readonly requireResource?: string;
	/** `tools/call` of `tool` answers 403 insufficient_scope until the access token carries `scope`. */
	readonly insufficientScope?: { readonly tool: string; readonly scope: string };
	/** Serve /mcp as a stateless 2026-07-28 server instead of a legacy session server. */
	readonly modern: boolean;
	/**
	 * Revoke the presented access token on the first modern MCP request with this method (or `continuation`: the first
	 * request carrying `requestState`) and answer it 401; the next token issued is accepted.
	 */
	readonly revokeOn?: string;
}

export function parseIdpOptions(argv: string[]): IdpOptions {
	const expireIndex = argv.indexOf("--expire-access");
	const expireAccessSec = expireIndex >= 0 ? Number.parseInt(argv[expireIndex + 1] ?? "3600", 10) : 3600;
	const scopeIndex = argv.indexOf("--refresh-scope");
	return {
		noS256: argv.includes("--no-s256"),
		rotateRefresh: argv.includes("--rotate-refresh"),
		cimd: argv.includes("--cimd"),
		oidcOnly: argv.includes("--oidc-only"),
		expireAccessSec: Number.isFinite(expireAccessSec) ? expireAccessSec : 3600,
		nullOptionalFields: argv.includes("--null-optional-fields"),
		iss: parseIssMode(argv),
		issSupported: argv.includes("--iss-supported"),
		strictRedirectUris: argv.includes("--strict-redirect"),
		refreshScope: scopeIndex >= 0 ? argv[scopeIndex + 1] : undefined,
		omitRefreshScope: argv.includes("--omit-refresh-scope"),
		clientSecret: parseClientSecret(argv),
		asScopes: flagValue(argv, "--as-scopes")?.split(","),
		noDiscovery: argv.includes("--no-discovery"),
		tokenError: parseTokenError(argv),
		noExpiresIn: argv.includes("--no-expires-in"),
		prmResource: flagValue(argv, "--prm-resource"),
		prmPath: flagValue(argv, "--prm-path"),
		noWellKnown: argv.includes("--no-well-known"),
		prmStatus: numberFlag(argv, "--prm-status"),
		prmScopes: flagValue(argv, "--prm-scopes")?.split(","),
		challengeScope: flagValue(argv, "--challenge-scope"),
		requireResource: flagValue(argv, "--require-resource"),
		insufficientScope: parseInsufficientScope(flagValue(argv, "--insufficient-scope")),
		modern: argv.includes("--modern"),
		revokeOn: argv.includes("--revoke-on") ? argv[argv.indexOf("--revoke-on") + 1] : undefined,
	};
}

function parseClientSecret(argv: string[]): IdpOptions["clientSecret"] {
	for (const method of ["client_secret_basic", "client_secret_post"] as const) {
		const prefix = `--require-${method.replaceAll("_", "-")}=`;
		const value = argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
		if (value === undefined) continue;
		const split = value.indexOf(":");
		return { method, id: value.slice(0, split), secret: value.slice(split + 1) };
	}
	return undefined;
}

// `--flag=value`.
function flagValue(argv: string[], flag: string): string | undefined {
	const entry = argv.find((arg) => arg.startsWith(`${flag}=`));
	return entry?.slice(flag.length + 1);
}

function numberFlag(argv: string[], flag: string): number | undefined {
	const value = flagValue(argv, flag);
	return value === undefined ? undefined : Number.parseInt(value, 10);
}

function parseInsufficientScope(value: string | undefined): IdpOptions["insufficientScope"] {
	if (value === undefined) return undefined;
	const [tool, scope] = value.split(":");
	if (tool === undefined || scope === undefined)
		throw new Error(`--insufficient-scope must be <tool>:<scope>, got ${value}`);
	return { tool, scope };
}

function parseTokenError(argv: string[]): IdpOptions["tokenError"] {
	const flag = argv.find((arg) => arg.startsWith("--token-error="));
	if (flag === undefined) return undefined;
	const [code, status] = flag.slice("--token-error=".length).split(":");
	if (code === undefined || code.length === 0) throw new Error(`--token-error needs a code, got ${flag}`);
	return { code, status: status === undefined ? 400 : Number.parseInt(status, 10) };
}

function parseIssMode(argv: string[]): IdpOptions["iss"] {
	const index = argv.indexOf("--iss");
	if (index < 0) return "omit";
	const mode = argv[index + 1];
	if (mode === "match" || mode === "mismatch") return mode;
	throw new Error(`--iss must be match or mismatch, got ${String(mode)}`);
}
