import { AuthError, type McpErrorOptions } from "../errors.ts";

// Distinguishes terminal auth failures (drop credentials, require re-auth) from
// transient ones (retry, keep credentials) and specific refusals.
export type OAuthFailureKind =
	| "s256_unsupported"
	| "needs_auth"
	| "invalid_grant"
	| "transient"
	| "state_mismatch"
	| "expired_code"
	| "no_verifier"
	| "headless"
	| "missing_env"
	| "authorization_denied"
	// A 403 insufficient_scope challenge: a sign-in with the larger scope set is needed (step-up).
	| "insufficient_scope"
	// The same operation was refused for scope again inside the step-up window: permanent for that operation.
	| "step_up_exhausted"
	// The protected resource metadata names a resource other than this MCP server (RFC 9728 section 3.3).
	| "resource_mismatch";

export interface OAuthFlowErrorOptions extends McpErrorOptions {
	/** RFC 6749 section 5.2 / 4.1.2.1 `error` the authorization server answered with. */
	readonly oauthError?: string;
	/** Its `error_description`, printable and bounded. */
	readonly oauthErrorDescription?: string;
}

export class OAuthFlowError extends AuthError {
	readonly oauthKind: OAuthFailureKind;
	readonly terminal: boolean;
	readonly oauthError?: string;
	readonly oauthErrorDescription?: string;

	constructor(oauthKind: OAuthFailureKind, message: string, options: OAuthFlowErrorOptions = {}) {
		super(message, options);
		this.name = "OAuthFlowError";
		this.oauthKind = oauthKind;
		this.terminal = TERMINAL_KINDS.has(oauthKind);
		this.oauthError = options.oauthError;
		this.oauthErrorDescription = options.oauthErrorDescription;
	}
}

const TERMINAL_KINDS = new Set<OAuthFailureKind>([
	"s256_unsupported",
	"needs_auth",
	"invalid_grant",
	"state_mismatch",
	"expired_code",
	"no_verifier",
	"headless",
	"missing_env",
	"authorization_denied",
	"insufficient_scope",
	"resource_mismatch",
]);

const TERMINAL_OAUTH_CODES = new Set(["invalid_grant", "invalid_token", "invalid_client", "unauthorized_client"]);

export function isInvalidGrant(error: unknown): boolean {
	const code = oauthErrorCode(error);
	if (code !== undefined) return TERMINAL_OAUTH_CODES.has(code);
	const text = errorText(error).toLowerCase();
	return text.includes("invalid_grant") || text.includes("invalid_token");
}

/**
 * What a failed token-endpoint request means for the stored sign-in, by the RFC 6749 section 5.2 `error` code:
 * - `grant_rejected`: the grant is spent (drop the tokens, keep the client registration);
 * - `client_rejected`: the client is refused (drop the tokens and the registration);
 * - `refused`: any other OAuth error (a new sign-in is needed, nothing is dropped);
 * - `transient`: the server is temporarily unavailable, or no OAuth answer arrived at all (network error,
 *   request timeout, an HTTP failure without an OAuth error body): retry and keep everything.
 */
export type TokenEndpointFailure = "grant_rejected" | "client_rejected" | "refused" | "transient";

const TRANSIENT_OAUTH_CODES = new Set(["temporarily_unavailable", "server_error", "slow_down"]);

export function classifyTokenEndpointFailure(error: unknown): TokenEndpointFailure {
	const code = oauthErrorCode(error);
	if (code === undefined || TRANSIENT_OAUTH_CODES.has(code)) return "transient";
	if (code === "invalid_grant" || code === "invalid_token") return "grant_rejected";
	if (code === "invalid_client" || code === "unauthorized_client") return "client_rejected";
	return "refused";
}

// SDK OAuth errors expose a machine-readable `errorCode` (RFC 6749 §5.2).
export function oauthErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { errorCode?: unknown }).errorCode;
	return typeof code === "string" ? code : undefined;
}

/** Text an authorization server sent, as it may be shown: printable ASCII on one line, at most 300 characters. */
export function boundedOAuthText(text: string): string {
	return text
		.replace(/[^\x20-\x7e]+/g, " ")
		.trim()
		.slice(0, 300);
}

// The authorization server's RFC 6749 §5.2 `error` and `error_description`: printable, one line, bounded.
export function describeOAuthError(error: unknown): string {
	const description = boundedOAuthText(error instanceof Error ? error.message : String(error));
	const code = oauthErrorCode(error);
	if (code === undefined) return description;
	return description.length === 0 ? code : `${code}: ${description}`;
}

function errorText(error: unknown): string {
	if (error instanceof Error) return `${error.name} ${error.message}`;
	return String(error);
}
