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
	/** `--token-error=<code>[:status]`: every refresh-token request is refused with this OAuth error (default status 400). */
	readonly tokenError?: { readonly code: string; readonly status: number };
	/** `--no-expires-in`: token responses carry no `expires_in`, so only a 401 shows a token is no longer valid. */
	readonly noExpiresIn: boolean;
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
		tokenError: parseTokenError(argv),
		noExpiresIn: argv.includes("--no-expires-in"),
		modern: argv.includes("--modern"),
		revokeOn: argv.includes("--revoke-on") ? argv[argv.indexOf("--revoke-on") + 1] : undefined,
	};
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
