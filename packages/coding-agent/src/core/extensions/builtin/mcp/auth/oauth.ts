import type {
	OAuthClientProvider,
	OAuthDiscoveryState,
	OAuthServerInfo,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { loadMcpSdkAuth } from "../sdk.lazy.ts";
import { isInvalidGrant, OAuthFlowError } from "./oauth-errors.ts";
import { oauthFetch } from "./oauth-fetch.ts";
import { validatedAuthorizationServerIssuer } from "./oauth-issuer.ts";
import type { McpOAuthProvider } from "./oauth-provider.ts";
import { assertS256Supported } from "./oauth-refresh.ts";

export interface OAuthFlowOptions {
	fetchFn?: FetchLike;
	discover?: (serverUrl: string) => Promise<OAuthServerInfo>;
}

export interface BeginAuthResult {
	status: "redirect" | "authorized";
	authorizationUrl: URL | undefined;
}

// Pre-flight: discover the authorization server and REFUSE (typed) if it does
// not advertise PKCE S256. Runs before any authorize redirect.
async function assertAuthorizable(
	provider: McpOAuthProvider,
	options: OAuthFlowOptions = {},
): Promise<OAuthServerInfo> {
	const info = await discover(provider, options);
	assertS256Supported(info.authorizationServerMetadata, provider.serverName);
	return info;
}

export async function beginAuthorization(
	provider: McpOAuthProvider,
	options: OAuthFlowOptions = {},
): Promise<BeginAuthResult> {
	await assertAuthorizable(provider, options);
	const { auth } = await loadMcpSdkAuth();
	const result = await auth(provider, { serverUrl: provider.serverUrl, fetchFn: oauthFetch(options.fetchFn) });
	return {
		status: result === "AUTHORIZED" ? "authorized" : "redirect",
		authorizationUrl: provider.lastAuthorizationUrl,
	};
}

// Paste flow: validates single-use state itself, then exchanges the code.
export async function completeAuthorization(
	provider: McpOAuthProvider,
	redirectInput: string,
	options: OAuthFlowOptions = {},
): Promise<void> {
	const { code, state, iss } = parseRedirect(redirectInput, provider);
	if (!provider.consumeState(state)) {
		throw new OAuthFlowError(
			"state_mismatch",
			`MCP server ${provider.serverName} authorization state did not match (possible CSRF or a stale/replayed link); restart with /mcp auth-start.`,
			{ serverName: provider.serverName },
		);
	}
	await finishAuthorization(provider, code, options, iss);
}

// Exchange an already-validated authorization code (state was checked by the loopback callback server) with the
// client, redirect URI, resource and PKCE verifier this flow authorized with. One token request: the SDK's auth()
// retries a refused exchange with the same code and clears credentials on the way, hiding the server's answer.
export async function finishAuthorization(
	provider: McpOAuthProvider,
	code: string,
	options: OAuthFlowOptions = {},
	iss?: string,
): Promise<void> {
	const discovery = assertAuthorizationResponseIssuer(provider, iss);
	const serverName = provider.serverName;
	if (provider.clientInformation() === undefined) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${serverName} has no client registration for this sign-in; restart with /mcp auth-start ${serverName}.`,
			{ serverName },
		);
	}
	const issuer = validatedAuthorizationServerIssuer(discovery, serverName);
	const { fetchToken, selectResourceURL } = await loadMcpSdkAuth();
	const resource = await selectResourceURL(provider.serverUrl, provider, discovery.resourceMetadata);
	try {
		await provider.withFreshAuthorization(async () => {
			const tokens = await fetchToken(provider, discovery.authorizationServerUrl, {
				metadata: discovery.authorizationServerMetadata,
				resource,
				authorizationCode: code,
				fetchFn: oauthFetch(options.fetchFn),
			});
			await provider.saveTokens({ ...tokens, issuer });
		});
	} catch (error) {
		if (isInvalidGrant(error) || isRejectedAuthorizationCode(error)) {
			// A refused code is spent; a refused client cannot sign in again. Stored tokens are another grant's.
			if (isRejectedClient(error)) await provider.invalidateCredentials("client");
			await provider.invalidateCredentials("verifier");
			throw new OAuthFlowError(
				"expired_code",
				`MCP server ${serverName} authorization server refused the authorization code (${describeOAuthError(error)}); restart with /mcp auth-start ${serverName}.`,
				{ cause: error, serverName },
			);
		}
		throw error;
	}
}

// RFC 9207: an authorization response that names another authorization server, or that omits `iss`
// although this server promises to send it, may have been injected by a mix-up attack; never exchange its code.
function assertAuthorizationResponseIssuer(provider: McpOAuthProvider, iss: string | undefined): OAuthDiscoveryState {
	const discovery = provider.discoveryState();
	if (discovery === undefined) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${provider.serverName} has no trusted authorization discovery; restart with /mcp auth-start ${provider.serverName}.`,
			{ serverName: provider.serverName },
		);
	}
	const metadata = discovery.authorizationServerMetadata;
	const issuer = validatedAuthorizationServerIssuer(discovery, provider.serverName);
	// The SDK keeps unknown metadata fields (loose schema) but does not type this RFC 9207 one.
	const promised =
		metadata !== undefined &&
		"authorization_response_iss_parameter_supported" in metadata &&
		metadata.authorization_response_iss_parameter_supported === true;
	if (iss === undefined && !promised) return discovery;
	if (iss !== undefined && iss === issuer) return discovery;
	throw new OAuthFlowError(
		"needs_auth",
		iss === undefined
			? `MCP server ${provider.serverName} authorization response has no issuer although its authorization server promises one; restart with /mcp auth-start ${provider.serverName}.`
			: `MCP server ${provider.serverName} authorization response names another authorization server (${iss}); restart with /mcp auth-start ${provider.serverName}.`,
		{ serverName: provider.serverName },
	);
}

export async function clientCredentialsGrant(
	provider: McpOAuthProvider,
	options: OAuthFlowOptions = {},
): Promise<void> {
	const info = await discover(provider, options);
	const clientInformation = provider.clientInformation();
	if (clientInformation === undefined) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${provider.serverName} client_credentials requires a clientId.`,
			{
				serverName: provider.serverName,
			},
		);
	}
	const requestedScope = provider.scopes?.join(" ");
	// Explicit delegate: spreading the class instance would drop its getters.
	const credentialsProvider: OAuthClientProvider = {
		get redirectUrl() {
			return undefined;
		},
		get clientMetadata() {
			return { ...provider.clientMetadata, scope: requestedScope };
		},
		clientInformation: () => clientInformation,
		tokens: () => undefined,
		saveTokens: () => undefined,
		redirectToAuthorization: () => undefined,
		saveCodeVerifier: () => undefined,
		codeVerifier: () => {
			throw new OAuthFlowError("no_verifier", "client_credentials has no PKCE verifier", {
				serverName: provider.serverName,
			});
		},
		prepareTokenRequest(scope?: string) {
			const params = new URLSearchParams({ grant_type: "client_credentials" });
			const requested = scope ?? requestedScope;
			if (requested !== undefined && requested.length > 0) params.set("scope", requested);
			return params;
		},
	};
	const { fetchToken } = await loadMcpSdkAuth();
	await provider.validateResourceURL(provider.serverUrl, provider.serverUrl);
	await provider.withFreshAuthorization(async () => {
		const tokens = await fetchToken(credentialsProvider, info.authorizationServerUrl, {
			metadata: info.authorizationServerMetadata,
			resource: new URL(provider.serverUrl),
			fetchFn: oauthFetch(options.fetchFn),
		});
		await provider.saveTokens({ ...tokens, issuer: validatedAuthorizationServerIssuer(info, provider.serverName) });
	});
}

export async function logout(provider: McpOAuthProvider): Promise<void> {
	await provider.store.clear();
}

async function discover(provider: McpOAuthProvider, options: OAuthFlowOptions): Promise<OAuthServerInfo> {
	const cached = provider.discoveryState();
	if (cached !== undefined) return cached;
	const { discoverOAuthServerInfo } = await loadMcpSdkAuth();
	const info =
		options.discover !== undefined
			? await options.discover(provider.serverUrl)
			: await discoverOAuthServerInfo(provider.serverUrl, { fetchFn: oauthFetch(options.fetchFn) });
	await provider.saveDiscoveryState(toDiscoveryState(info));
	return info;
}

function toDiscoveryState(info: OAuthServerInfo): OAuthDiscoveryState {
	return {
		authorizationServerUrl: info.authorizationServerUrl,
		authorizationServerMetadata: info.authorizationServerMetadata,
		resourceMetadata: info.resourceMetadata,
	};
}

function parseRedirect(
	input: string,
	provider: McpOAuthProvider,
): { code: string; state: string | undefined; iss: string | undefined } {
	const serverName = provider.serverName;
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${serverName} received a malformed redirect URL; paste the full http://127.0.0.1/... address from your browser.`,
			{ serverName },
		);
	}
	assertAuthorizationResponseIssuer(provider, url.searchParams.get("iss") ?? undefined);
	const error = url.searchParams.get("error");
	if (error !== null) {
		throw new OAuthFlowError("needs_auth", `MCP server ${serverName} authorization failed: ${error}`, { serverName });
	}
	const code = url.searchParams.get("code");
	if (code === null || code.length === 0) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${serverName} redirect URL has no authorization code; ensure you copied the entire address.`,
			{ serverName },
		);
	}
	return { code, state: url.searchParams.get("state") ?? undefined, iss: url.searchParams.get("iss") ?? undefined };
}

function isRejectedClient(error: unknown): boolean {
	const code = oauthErrorCode(error);
	return code === "invalid_client" || code === "unauthorized_client";
}

function oauthErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("errorCode" in error)) return undefined;
	return typeof error.errorCode === "string" ? error.errorCode : undefined;
}

// The authorization server's RFC 6749 §5.2 `error` and `error_description`: printable, one line, bounded.
function describeOAuthError(error: unknown): string {
	const description = (error instanceof Error ? error.message : String(error))
		.replace(/[^\x20-\x7e]+/g, " ")
		.trim()
		.slice(0, 300);
	const code = oauthErrorCode(error);
	if (code === undefined) return description;
	return description.length === 0 ? code : `${code}: ${description}`;
}

function isRejectedAuthorizationCode(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return (
		message.includes("authorization code invalid") ||
		(message.includes("authorization code") && message.includes("used")) ||
		message.includes("pkce verification failed")
	);
}
