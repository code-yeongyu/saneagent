import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { loadMcpSdkAuth } from "../sdk.lazy.ts";
import {
	boundedOAuthText,
	describeOAuthError,
	isInvalidGrant,
	OAuthFlowError,
	oauthErrorCode,
} from "./oauth-errors.ts";
import { oauthFetch } from "./oauth-fetch.ts";
import { validatedAuthorizationServerIssuer } from "./oauth-issuer.ts";
import type { McpOAuthProvider } from "./oauth-provider.ts";
import { assertS256Supported } from "./oauth-refresh.ts";
import type { McpAuthorizationFlow } from "./token-store.ts";
import { selectMcpResource } from "./resource.ts";
import { scopeUnion, selectAuthorizationScope } from "./scope.ts";
import { discoverForSignIn, type SignInDiscoveryOptions } from "./sign-in-discovery.ts";

export type OAuthFlowOptions = SignInDiscoveryOptions;

export interface BeginAuthResult {
	status: "redirect" | "authorized";
	authorizationUrl: URL | undefined;
}

// Pre-flight: discover the authorization server and REFUSE (typed) if it does not advertise PKCE S256, or if its
// metadata names another resource. Runs before any authorize redirect.
export async function beginAuthorization(
	provider: McpOAuthProvider,
	options: OAuthFlowOptions = {},
): Promise<BeginAuthResult> {
	const { info, challenge } = await discoverForSignIn(provider, options);
	assertS256Supported(info.authorizationServerMetadata, provider.serverName);
	const stepUpScope = provider.challenges.stepUpScope();
	const scope = selectAuthorizationScope({
		stepUpScope,
		grantedScope: provider.store.read()?.scope,
		challengeScope: challenge?.scope,
		configuredScopes: provider.scopes,
		scopesSupported: info.resourceMetadata?.scopes_supported,
		authorizationServerScopes: info.authorizationServerMetadata?.scopes_supported,
		refreshTokenGrant: provider.clientMetadata.grant_types?.includes("refresh_token") === true,
	});
	const { auth } = await loadMcpSdkAuth();
	const run = () => auth(provider, { serverUrl: provider.serverUrl, scope, fetchFn: oauthFetch(options.fetchFn) });
	const result = stepUpScope === undefined ? await run() : await provider.withoutStoredGrant(run);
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
	const { code, iss } = parseRedirect(redirectInput, provider);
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
	const flow = assertAuthorizationResponseIssuer(provider, iss);
	const serverName = provider.serverName;
	const client = provider.clientInformation();
	if (client === undefined || (flow.clientId !== undefined && client.client_id !== flow.clientId)) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${serverName} has no client registration for this sign-in; restart with /mcp auth-start ${serverName}.`,
			{ serverName },
		);
	}
	const issuer = flow.issuer;
	const { fetchToken } = await loadMcpSdkAuth();
	try {
		await provider.withFreshAuthorization(async () => {
			const tokens = await fetchToken(provider, flow.authorizationServerUrl, {
				metadata: flow.authorizationServerMetadata,
				// RFC 8707: the resource this flow authorized with, byte for byte (D-04).
				resource: flow.resource,
				authorizationCode: code,
				fetchFn: oauthFetch(options.fetchFn),
			});
			await provider.saveTokens({ ...tokens, issuer });
		});
		// The answer is redeemed: its verifier and flow record are spent.
		await provider.invalidateCredentials("verifier");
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
// The expected issuer is the one this flow redirected to (D-22), never the store's discovery at answer time.
export function assertAuthorizationResponseIssuer(
	provider: McpOAuthProvider,
	iss: string | undefined,
): McpAuthorizationFlow {
	const flow = provider.authorizationFlow();
	if (flow === undefined) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${provider.serverName} has no record of the sign-in this answer belongs to; restart with /mcp auth-start ${provider.serverName}.`,
			{ serverName: provider.serverName },
		);
	}
	if (iss === undefined && !flow.issParameterSupported) return flow;
	if (iss !== undefined && iss === flow.issuer) return flow;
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
	const { info } = await discoverForSignIn(provider, { ...options, probe: false });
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
	const requestedScope = scopeUnion(provider.scopes, provider.challenges.stepUpScope());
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
	const resource = await selectMcpResource(provider.serverUrl, info.resourceMetadata, provider.serverName);
	await provider.withFreshAuthorization(async () => {
		const tokens = await fetchToken(credentialsProvider, info.authorizationServerUrl, {
			metadata: info.authorizationServerMetadata,
			resource,
			fetchFn: oauthFetch(options.fetchFn),
		});
		await provider.saveTokens({ ...tokens, issuer: validatedAuthorizationServerIssuer(info, provider.serverName) });
	});
}

export async function logout(provider: McpOAuthProvider): Promise<void> {
	await provider.store.clear();
}

function parseRedirect(input: string, provider: McpOAuthProvider): { code: string; iss: string | undefined } {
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
	// Spec 2026-07-28 security considerations: an answer with a missing or unknown state is discarded, and the pending
	// state stays valid for the right answer.
	if (!provider.consumeState(url.searchParams.get("state") ?? undefined)) {
		throw new OAuthFlowError(
			"state_mismatch",
			`MCP server ${serverName} authorization state did not match (possible CSRF or a stale/replayed link); paste the redirect of the current sign-in, or restart with /mcp auth-start ${serverName}.`,
			{ serverName },
		);
	}
	const iss = url.searchParams.get("iss") ?? undefined;
	assertAuthorizationResponseIssuer(provider, iss);
	const error = url.searchParams.get("error");
	if (error !== null) throw authorizationDenied(serverName, error, url.searchParams.get("error_description"));
	const code = url.searchParams.get("code");
	if (code === null || code.length === 0) {
		throw new OAuthFlowError(
			"needs_auth",
			`MCP server ${serverName} redirect URL has no authorization code; ensure you copied the entire address.`,
			{ serverName },
		);
	}
	return { code, iss };
}

/** RFC 6749 section 4.1.2.1: the authorization server refused the sign-in; its error and description are shown. */
export function authorizationDenied(serverName: string, error: string, description: string | null): OAuthFlowError {
	const code = boundedOAuthText(error);
	const detail = description === null ? "" : boundedOAuthText(description);
	return new OAuthFlowError(
		"authorization_denied",
		`MCP server ${serverName} sign-in was refused by its authorization server (${code}${detail.length === 0 ? "" : `: ${detail}`}).`,
		{ serverName, oauthError: code, oauthErrorDescription: detail.length === 0 ? undefined : detail },
	);
}

function isRejectedClient(error: unknown): boolean {
	const code = oauthErrorCode(error);
	return code === "invalid_client" || code === "unauthorized_client";
}

function isRejectedAuthorizationCode(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	return (
		message.includes("authorization code invalid") ||
		(message.includes("authorization code") && message.includes("used")) ||
		message.includes("pkce verification failed")
	);
}
