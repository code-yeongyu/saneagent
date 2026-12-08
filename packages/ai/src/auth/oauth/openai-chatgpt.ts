/**
 * OpenAI Responses API token sharing through Sign in with ChatGPT.
 *
 * This public-client flow uses no client secret and sends the resulting user
 * access token directly to api.openai.com.
 */

import { randomBytes } from "node:crypto";
import { configuredOAuthBrandName } from "../../utils/oauth-page.ts";
import {
	classifyOAuthRefreshFailure,
	OAuthClientConfigurationError,
	OAuthReauthorizationRequiredError,
	OAuthTokenEndpointError,
} from "../../utils/oauth-refresh-error.ts";
import type {
	LoginOptions,
	LogoutOptions,
	OAuthAuth,
	OAuthCredential,
	OAuthRevocationResult,
	ProviderAuthInteraction,
} from "../types.ts";
import {
	authorizationResultFromManualInput,
	type CallbackServer,
	DEFAULT_REDIRECT_URI,
	OpenAIReauthorizationError,
	startCallbackServer,
} from "./openai-chatgpt-callback.ts";
import { createOpenAIIdTokenVerifier, type OpenAIIdTokenDependencies } from "./openai-id-token.ts";
import { getWireIdentity } from "../../wire-identity.ts";
import { generatePKCE } from "./pkce.ts";

// Only first-time registration uses this entrypoint; returning accounts keep their issued ID.
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
const RESOURCE = "https://api.openai.com/v1";
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
// Refresh this long before the real expiry so a request never starts with a token about to expire.
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

type TokenResponse = {
	access_token?: unknown;
	refresh_token?: unknown;
	expires_in?: unknown;
	id_token?: unknown;
	scope?: unknown;
};

class OpenAIPlanUsageNotEnabledError extends Error {
	readonly code = "plan_usage_not_enabled";
	readonly recovery = ["enable_plan_usage", "use_api_key"] as const;

	constructor() {
		super("ChatGPT plan usage is not enabled. Enable ChatGPT plan usage or use an API key.");
		this.name = "OpenAIPlanUsageNotEnabledError";
	}
}

function randomValue(): string {
	return randomBytes(32).toString("base64url");
}

/** Read machine codes only; error_description is diagnostic text, not a recovery signal. */
function tokenErrorCode(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const error: unknown = Reflect.get(value, "error");
	if (typeof error === "string") return error;
	const code: unknown = Reflect.get(value, "code");
	if (typeof code === "string") return code;
	const type: unknown = Reflect.get(value, "type");
	return tokenErrorCode(error) ?? (typeof type === "string" ? type : undefined);
}

async function requestToken(
	body: URLSearchParams,
	signal: AbortSignal,
	fetchToken: OpenAIIdTokenDependencies["fetch"],
): Promise<TokenResponse> {
	const response = await fetchToken(TOKEN_URL, {
		method: "POST",
		headers: {
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		},
		body,
		signal,
	});
	if (!response.ok) {
		const responseBody = await response.text().catch(() => "");
		const error = new OAuthTokenEndpointError(
			`OpenAI OAuth token request failed (${response.status}): ${responseBody || response.statusText}`,
			response.status,
		);
		if (body.get("grant_type") === "refresh_token" && classifyOAuthRefreshFailure(error) === "permanent") {
			let code: string | undefined;
			try {
				const parsed: unknown = JSON.parse(responseBody);
				code = tokenErrorCode(parsed);
			} catch {
				// Non-JSON errors retain the HTTP status and diagnostic below.
			}
			switch (code) {
				case "invalid_grant":
				case "invalid_refresh_token":
				case "token_expired":
				case "refresh_token_expired":
				case "refresh_token_invalidated":
				case "refresh_token_reused":
					throw new OAuthReauthorizationRequiredError(code, response.status, error);
				case "invalid_client":
					throw new OAuthClientConfigurationError(response.status, error);
			}
		}
		throw error;
	}
	const data: unknown = await response.json();
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new Error("OpenAI OAuth token response must be an object");
	}
	return data as TokenResponse;
}

function requireTokenString(value: unknown, field: "access_token" | "refresh_token" | "scope"): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`OpenAI OAuth token response has invalid ${field}`);
	}
	return value;
}

function credentialFromTokenResponse(token: TokenResponse, clientId: string, now: () => number): OAuthCredential {
	const access = requireTokenString(token.access_token, "access_token");
	const refresh = requireTokenString(token.refresh_token, "refresh_token");
	const scope = requireTokenString(token.scope, "scope");
	if (typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
		throw new Error("OpenAI OAuth token response has invalid expires_in");
	}
	const scopes = scope.trim().split(/\s+/).filter(Boolean);
	return {
		type: "oauth",
		access,
		refresh,
		expires: now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS,
		clientId,
		scopes,
		planUsageEnabled: scopes.includes(DIRECT_TOKEN_SCOPE),
	};
}

async function exchangeAuthorizationCode(
	code: string,
	verifier: string,
	clientId: string,
	redirectUri: string,
	signal: AbortSignal,
	nonce: string,
	deps: OpenAIIdTokenDependencies,
	verifyIdToken: ReturnType<typeof createOpenAIIdTokenVerifier>,
): Promise<OAuthCredential> {
	const token = await requestToken(
		new URLSearchParams({
			grant_type: "authorization_code",
			client_id: clientId,
			code,
			code_verifier: verifier,
			redirect_uri: redirectUri,
			resource: RESOURCE,
		}),
		signal,
		deps.fetch,
	);
	const identity = await verifyIdToken(token.id_token, clientId, nonce, signal);
	return { ...credentialFromTokenResponse(token, clientId, deps.now), ...identity, idToken: token.id_token as string };
}

async function refreshAccessToken(
	credential: OAuthCredential,
	signal: AbortSignal,
	deps: OpenAIIdTokenDependencies,
): Promise<OAuthCredential> {
	// The refresh token of a refused grant is cleared from storage (senpi#5033): only a new sign-in renews it.
	if (!credential.refresh) throw new OAuthReauthorizationRequiredError("invalid_grant", 400);
	const clientId = credential.clientId;
	if (typeof clientId !== "string" || clientId.trim().length === 0) {
		throw new Error("Stored OpenAI OAuth credential does not contain an issued client ID; reconnect ChatGPT");
	}
	const token = await requestToken(
		new URLSearchParams({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: credential.refresh,
			resource: RESOURCE,
		}),
		signal,
		deps.fetch,
	);
	// A refresh may return a new id_token; it is not stored. The sign-in's id_token is the one this flow verified
	// (nonce, audience, signature), so it stays the `id_token_hint` for a later reauthorization.
	return { ...credential, ...credentialFromTokenResponse(token, clientId, deps.now) };
}

async function revokeSession(credential: OAuthCredential, options?: LogoutOptions): Promise<OAuthRevocationResult> {
	const unconfirmed: OAuthRevocationResult = { status: "remote_revocation_unconfirmed" };
	if (!credential.refresh || typeof credential.clientId !== "string" || !credential.clientId.trim()) {
		return unconfirmed;
	}
	const signal = AbortSignal.any([...(options?.signal ? [options.signal] : []), AbortSignal.timeout(15_000)]);
	const sleep =
		options?.sleep ??
		((milliseconds: number) =>
			new Promise<void>((resolve, reject) => {
				signal.throwIfAborted();
				const onAbort = () => {
					clearTimeout(timer);
					reject(signal.reason);
				};
				const timer = setTimeout(() => {
					signal.removeEventListener("abort", onAbort);
					resolve();
				}, milliseconds);
				signal.addEventListener("abort", onAbort, { once: true });
			}));
	let endpoint: string | undefined;
	const delays = [250, 1000];
	for (let attempt = 0; attempt <= delays.length; attempt++) {
		try {
			signal.throwIfAborted();
			if (attempt > 0) await sleep(delays[attempt - 1]);
			if (!endpoint) {
				const discovery = await fetch(DISCOVERY_URL, { signal, redirect: "error" });
				if (!discovery.ok) {
					if (discovery.status >= 500) continue;
					return unconfirmed;
				}
				const metadata: unknown = await discovery.json();
				if (
					typeof metadata !== "object" ||
					metadata === null ||
					!("revocation_endpoint" in metadata) ||
					typeof metadata.revocation_endpoint !== "string"
				) {
					return unconfirmed;
				}
				const url = new URL(metadata.revocation_endpoint);
				if (url.protocol !== "https:" || url.username || url.password) return unconfirmed;
				endpoint = url.href;
			}
			const response = await fetch(endpoint, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					token: credential.refresh,
					token_type_hint: "refresh_token",
					client_id: credential.clientId,
				}),
				signal,
				redirect: "error",
			});
			// RFC 7009 returns an empty 200 for both revoked and already-invalid tokens.
			if (response.status === 200) return { status: "revoked" };
			if (response.status < 500) return unconfirmed;
		} catch {
			if (signal.aborted) return unconfirmed;
		}
	}
	return unconfirmed;
}

/** OpenAI identifies each installation ("agent host") by a stable URI such as `urn:uuid:<uuid>`. */
function agentHostId(deviceId: string | undefined): string {
	if (!deviceId || !UUID_PATTERN.test(deviceId)) {
		throw new Error("Sign in with ChatGPT requires a device ID (UUID) for this installation");
	}
	return `urn:uuid:${deviceId.toLowerCase()}`;
}

async function loginOpenAIChatGPT(
	interaction: ProviderAuthInteraction,
	options: LoginOptions | undefined,
	deps: OpenAIIdTokenDependencies,
	verifyIdToken: ReturnType<typeof createOpenAIIdTokenVerifier>,
): Promise<OAuthCredential> {
	const existing = options?.reauthorize;
	if (
		(options?.planUsageConsent && !existing) ||
		(existing &&
			(typeof existing.clientId !== "string" ||
				!existing.clientId.trim() ||
				existing.clientId === DYNAMIC_CLIENT_ID ||
				typeof existing.subject !== "string" ||
				!existing.subject.trim()))
	) {
		throw new OpenAIReauthorizationError("invalid_account");
	}
	const savedClientId = existing?.clientId;
	const hostId = agentHostId(options?.getDeviceId?.());
	const { verifier, challenge } = await generatePKCE();
	const state = randomValue();
	const nonce = randomValue();
	let callback: CallbackServer | undefined;
	try {
		callback = await startCallbackServer(state, savedClientId);
	} catch (error) {
		interaction.notify({
			type: "info",
			message: `Could not listen on ${DEFAULT_REDIRECT_URI}; paste the final redirect URL to continue. ${error instanceof Error ? error.message : String(error)}`,
		});
	}
	const redirectUri = callback?.redirectUri ?? DEFAULT_REDIRECT_URI;

	const authorizationUrl = new URL(AUTHORIZE_URL);
	authorizationUrl.search = new URLSearchParams({
		client_id: savedClientId ?? DYNAMIC_CLIENT_ID,
		ext_agent_host_id: hostId,
		response_type: "code",
		redirect_uri: redirectUri,
		resource: RESOURCE,
		scope: SCOPE,
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
		nonce,
	}).toString();
	if (existing) {
		if (existing.idToken) authorizationUrl.searchParams.set("id_token_hint", existing.idToken);
		if (existing.email) authorizationUrl.searchParams.set("login_hint", existing.email);
	} else {
		// Display metadata on OpenAI's consent screen (the user can edit it); not tied to the issued client ID.
		authorizationUrl.searchParams.set(
			"agent_name_hint",
			options?.appName ?? configuredOAuthBrandName() ?? getWireIdentity(),
		);
	}
	if (options?.planUsageConsent) authorizationUrl.searchParams.set("prompt", "consent");
	interaction.notify({
		type: "auth_url",
		url: authorizationUrl.toString(),
		instructions:
			"Complete sign-in in your browser. If the callback does not complete, paste the final redirect URL here.",
	});

	const manualAbort = new AbortController();
	const manualCode = interaction
		.prompt({
			type: "manual_code",
			message: "Complete login in your browser, or paste the final redirect URL here:",
			placeholder: redirectUri,
			signal: AbortSignal.any([manualAbort.signal, interaction.signal]),
		})
		.then((input) => authorizationResultFromManualInput(input, state, redirectUri, savedClientId));

	try {
		const result = await (callback ? Promise.race([callback.result, manualCode]) : manualCode);
		interaction.notify({ type: "progress", message: "Exchanging authorization code for tokens..." });
		const credential = await exchangeAuthorizationCode(
			result.code,
			verifier,
			result.clientId,
			redirectUri,
			interaction.signal,
			nonce,
			deps,
			verifyIdToken,
		);
		if (existing && credential.subject !== existing.subject) {
			throw new OpenAIReauthorizationError("subject_mismatch");
		}
		return credential;
	} catch (error) {
		if (interaction.signal.aborted) throw new Error("Login cancelled");
		throw error;
	} finally {
		manualAbort.abort();
		callback?.server.close();
		// close() only stops accepting new connections. Browsers open spare connections ahead of
		// time, and one that has not sent a request yet stays open and attached to this server.
		// A later login in the same process starts a new server with a new state, but the browser
		// may send that login's callback over the spare connection. This server would then handle
		// it and reject it with "OAuth state mismatch", and the new login would never see it.
		callback?.server.closeAllConnections();
	}
}

export function createOpenAIChatGPTOAuth(dependencies: Partial<OpenAIIdTokenDependencies> = {}) {
	const deps: OpenAIIdTokenDependencies = {
		fetch: dependencies.fetch ?? ((url, init) => fetch(url, init)),
		now: dependencies.now ?? (() => Date.now()),
	};
	const verifyIdToken = createOpenAIIdTokenVerifier(deps);
	return {
		name: "OpenAI (ChatGPT subscription)",
		isSubscription: true,
		loginLabel: "Sign in with ChatGPT",
		login: (interaction: ProviderAuthInteraction, options?: LoginOptions) =>
			loginOpenAIChatGPT(interaction, options, deps, verifyIdToken),
		refresh: (credential, signal) => refreshAccessToken(credential, signal, deps),
		revoke: revokeSession,
		async check({ credential }) {
			if (!credential?.access || !credential.refresh || credential.signedOut === true) return undefined;
			return { type: "oauth", source: "OAuth" };
		},
		async toAuth(credential) {
			if (credential.planUsageEnabled === false || !credential.scopes?.includes(DIRECT_TOKEN_SCOPE)) {
				throw new OpenAIPlanUsageNotEnabledError();
			}
			return { apiKey: credential.access };
		},
	} satisfies OAuthAuth;
}

export const openaiChatGPTOAuth = createOpenAIChatGPTOAuth();
