/**
 * Google per-user quota sign-in (Google AI Ultra plan): Google OAuth for the host app's own "Desktop app" client
 * with a loopback redirect, PKCE, \`state\` and \`nonce\`, and DPoP (RFC 9449). Google binds the refresh token to a
 * P-256 key pair created at sign-in, so every token-endpoint call carries a proof signed with that key. Model
 * calls use the access token as a plain Bearer token.
 *
 * Tokens and the DPoP private key live only in the injected \`SecretStore\` (the OS keyring). The credential the
 * app persists carries non-secret metadata plus opaque \`keyring:\` handles whose fingerprint changes with each
 * token, so the generic refresh bookkeeping still sees a new token after every refresh.
 *
 * senpi ships no client: Google approves each app's client separately and forbids reusing another app's.
 *
 * NOTE: This module uses node:http through the callback server. It is only reachable through the lazily
 * loaded OAuth flow modules, never from browser-facing entry points.
 */

import { OAuthReauthorizationRequiredError, OAuthTokenEndpointError } from "../../utils/oauth-refresh-error.ts";
import type { SecretStore } from "../secret-store.ts";
import type { OAuthAuth, OAuthCredential, OAuthRevocationResult, ProviderAuthInteraction } from "../types.ts";
import { startOAuthCallbackServer, waitForCallbackOrManualInput } from "./callback-server.ts";
import { generatePKCE } from "./pkce.ts";

/** The host app's own Google "Desktop app" OAuth client, approved by Google for per-user quota. */
export interface GooglePerUserQuotaClient {
	clientId: string;
	clientSecret: string;
}

export interface GooglePerUserQuotaEndpoints {
	authorizeUrl: string;
	tokenUrl: string;
}

export interface GooglePerUserQuotaOAuthOptions {
	client: GooglePerUserQuotaClient;
	/** Where tokens and the DPoP key are kept: the OS keyring in apps, a fake in tests. */
	secretStore: SecretStore;
	/** Overrides for tests; production uses Google's endpoints. */
	endpoints?: Partial<GooglePerUserQuotaEndpoints>;
	/** Clock in epoch milliseconds; injectable for tests. */
	now?: () => number;
}

const GOOGLE_PER_USER_QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
export const GOOGLE_PER_USER_QUOTA_SCOPES =
	"openid email profile https://www.googleapis.com/auth/generative-language.peruserquota";
/** Google grants per-user quota access for 7 days; after that only a new sign-in renews it. */
export const GOOGLE_PER_USER_QUOTA_GRANT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const NAME = "Google AI Ultra plan";
const CALLBACK_PATH = "/oauth2callback";
// Long enough to finish a plan upgrade checkout in the browser.
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 30_000;
const KEYRING_PREFIX = "google-per-user-quota:";
const UNPAID_SERVICES_TERMS_URL = "https://ai.google.dev/gemini-api/terms#unpaid-services";
const SIGN_IN_AGAIN = "Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.";
const GRANT_ENDED = "Your Google AI Ultra plan sign-in is older than 7 days. Run /login to sign in again.";

/** P-256 private key in JWK form. The DPoP header carries only the public \`kty\`, \`crv\`, \`x\`, \`y\`. */
interface EcPrivateJwk {
	kty: string;
	crv: string;
	x: string;
	y: string;
	d: string;
}

/** What the keyring holds for one sign-in. */
interface KeyringSecrets {
	access: string;
	refresh: string;
	dpopKey: EcPrivateJwk;
	/** Latest \`DPoP-Nonce\` of a refresh response; saves a \`use_dpop_nonce\` round trip. */
	dpopNonce?: string;
}

interface TokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	scope?: string;
	id_token?: string;
	error?: string;
	error_description?: string;
}

interface TokenResult {
	status: number;
	body: TokenResponse;
	nonce: string | undefined;
	/** Google's clock in Unix seconds, from the \`Date\` header. */
	serverTime: number | undefined;
}

/** A sign-in that only a new \`/login\` can repair. */
class GooglePerUserQuotaSignInRequiredError extends OAuthReauthorizationRequiredError {
	constructor(
		code: "invalid_grant" | "refresh_token_expired" | "invalid_refresh_token",
		message: string,
		cause?: unknown,
	) {
		super(code, 401, cause);
		this.name = "GooglePerUserQuotaSignInRequiredError";
		this.message = message;
	}
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
	let binary = "";
	for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64urlDecode(text: string): string {
	const padded = text.replaceAll("-", "+").replaceAll("_", "/");
	const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
	return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

function randomToken(byteLength: number): string {
	return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function sha256(text: string): Promise<string> {
	return base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function createDpopKey(): Promise<EcPrivateJwk> {
	const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
	const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
	if (!kty || !crv || !x || !y || !d) throw new Error("Failed to create the DPoP key");
	return { kty, crv, x, y, d };
}

class GooglePerUserQuotaFlow {
	private readonly client: GooglePerUserQuotaClient;
	private readonly secrets: SecretStore;
	private readonly endpoints: GooglePerUserQuotaEndpoints;
	private readonly now: () => number;

	constructor(options: GooglePerUserQuotaOAuthOptions) {
		this.client = options.client;
		this.secrets = options.secretStore;
		this.endpoints = {
			authorizeUrl: options.endpoints?.authorizeUrl ?? AUTHORIZE_URL,
			tokenUrl: options.endpoints?.tokenUrl ?? TOKEN_URL,
		};
		this.now = options.now ?? Date.now;
	}

	async login(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
		const { verifier, challenge } = await generatePKCE();
		const state = randomToken(32);
		const nonce = randomToken(32);
		const dpopKey = await createDpopKey();
		const finish = (code: string): Promise<OAuthCredential> =>
			this.finishSignIn(code, { verifier, nonce, dpopKey, redirectUri: callback.redirectUri }, interaction);

		// Loopback only, on a free port: Desktop app clients accept any port.
		const callback = await startOAuthCallbackServer({
			providerName: NAME,
			host: "127.0.0.1",
			port: 0,
			path: CALLBACK_PATH,
			state,
			// Finishing inside the callback lets the browser page show a failed exchange instead of "Signed in".
			complete: finish,
			signal: interaction.signal,
			timeoutMs: CALLBACK_TIMEOUT_MS,
		});

		try {
			const params = new URLSearchParams({
				client_id: this.client.clientId,
				redirect_uri: callback.redirectUri,
				response_type: "code",
				scope: GOOGLE_PER_USER_QUOTA_SCOPES,
				code_challenge: challenge,
				code_challenge_method: "S256",
				state,
				nonce,
			});
			interaction.notify({ type: "auth_url", url: `${this.endpoints.authorizeUrl}?${params.toString()}` });
			// Google's branding rules ask for this notice at sign-in. It follows the link because clients may clear
			// earlier output when they show the link.
			interaction.notify({
				type: "info",
				message:
					"Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
				links: [{ label: "Unpaid Services terms", url: UNPAID_SERVICES_TERMS_URL }],
			});

			const result = await waitForCallbackOrManualInput(interaction, callback, {
				message:
					"Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here:",
				placeholder: callback.redirectUri,
			});
			if (result.type === "callback") return result.value;

			// The URL the browser landed on after consent; a matching \`state\` proves it belongs to this sign-in.
			const url = new URL(result.input.trim());
			if (url.searchParams.get("state") !== state) throw new Error("Sign-in state mismatch");
			const error = url.searchParams.get("error");
			if (error === "access_denied") throw new Error("Sign-in was canceled");
			if (error) throw new Error(`Google sign-in failed: ${error}`);
			const code = url.searchParams.get("code");
			if (!code) throw new Error("Missing authorization code");
			return await finish(code);
		} finally {
			callback.close();
		}
	}

	private async finishSignIn(
		code: string,
		session: { verifier: string; nonce: string; dpopKey: EcPrivateJwk; redirectUri: string },
		interaction: ProviderAuthInteraction,
	): Promise<OAuthCredential> {
		interaction.notify({ type: "progress", message: "Finishing sign-in..." });
		// The code-exchange proof uses the code's hash as jti; a random jti fails and burns the single-use code.
		const jti = await sha256(code);
		const { status, body, nonce } = await this.requestToken(
			{ grant_type: "authorization_code", code, code_verifier: session.verifier, redirect_uri: session.redirectUri },
			session.dpopKey,
			() => jti,
			undefined,
			interaction.signal,
		);
		if (status !== 200 || !body.access_token || !body.refresh_token) {
			throw new OAuthTokenEndpointError(tokenErrorText("Google sign-in failed", status, body), status, {
				oauthError: body.error,
			});
		}
		const scopes = (body.scope ?? "").split(" ").filter(Boolean);
		if (!scopes.includes(GOOGLE_PER_USER_QUOTA_SCOPE)) {
			throw new Error("Google did not grant access to the Google AI Ultra plan. Sign in again and allow access.");
		}
		const identity = this.checkIdToken(body.id_token, session.nonce);
		const keyringId = randomToken(16);
		// Google asks clients to cache the exchange's DPoP nonce for the next token request.
		const secrets: KeyringSecrets = {
			access: body.access_token,
			refresh: body.refresh_token,
			dpopKey: session.dpopKey,
			...(nonce && { dpopNonce: nonce }),
		};
		await this.writeSecrets(keyringId, secrets);
		const signedInAt = this.now();
		const grantExpires = signedInAt + GOOGLE_PER_USER_QUOTA_GRANT_LIFETIME_MS;
		return {
			type: "oauth",
			...(await handles(keyringId, secrets)),
			expires: Math.min(signedInAt + (body.expires_in ?? 3599) * 1000, grantExpires),
			subject: identity.subject,
			...(identity.email && { email: identity.email }),
			issuer: identity.issuer,
			clientId: this.client.clientId,
			scopes,
			keyringId,
			grantExpires,
		};
	}

	/** Check issuer, audience, nonce and expiry as Google's docs require. */
	private checkIdToken(
		idToken: string | undefined,
		nonce: string,
	): { subject: string; email?: string; issuer: string } {
		if (!idToken) throw new Error("Google sign-in returned no ID token");
		// The token comes straight from Google's token endpoint over TLS, so its claims are read without verifying
		// the signature (OpenID Connect Core 3.1.3.7).
		let claims: { iss?: unknown; aud?: unknown; exp?: unknown; nonce?: unknown; sub?: unknown; email?: unknown };
		try {
			claims = JSON.parse(base64urlDecode(idToken.split(".")[1] ?? "")) as typeof claims;
		} catch {
			throw new Error("Google sign-in returned an ID token that failed validation");
		}
		const issuer = claims.iss;
		const issuerOk = issuer === "https://accounts.google.com" || issuer === "accounts.google.com";
		const notExpired = typeof claims.exp === "number" && claims.exp * 1000 > this.now() - 60_000;
		if (
			!issuerOk ||
			claims.aud !== this.client.clientId ||
			claims.nonce !== nonce ||
			!notExpired ||
			typeof claims.sub !== "string"
		) {
			throw new Error("Google sign-in returned an ID token that failed validation");
		}
		return {
			subject: claims.sub,
			issuer: issuer as string,
			...(typeof claims.email === "string" && { email: claims.email }),
		};
	}

	async refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
		this.assertGrantActive(credential);
		const keyringId = keyringIdOf(credential);
		const secrets = await this.readSecrets(keyringId);
		const { status, body, nonce } = await this.requestToken(
			{ grant_type: "refresh_token", refresh_token: secrets.refresh },
			secrets.dpopKey,
			() => randomToken(24),
			secrets.dpopNonce,
			signal,
		);
		if (status !== 200 || !body.access_token) {
			// Google's docs name these as final: the grant expired or was revoked, or the client lost access.
			if (body.error === "invalid_grant" || body.error === "unauthorized_client") {
				throw new GooglePerUserQuotaSignInRequiredError(
					"invalid_grant",
					SIGN_IN_AGAIN,
					tokenErrorText("refresh", status, body),
				);
			}
			throw new OAuthTokenEndpointError(tokenErrorText("Google token refresh failed", status, body), status, {
				oauthError: body.error,
			});
		}
		const next: KeyringSecrets = {
			...secrets,
			access: body.access_token,
			refresh: body.refresh_token ?? secrets.refresh,
			...(nonce && { dpopNonce: nonce }),
		};
		await this.writeSecrets(keyringId, next);
		return {
			...credential,
			...(await handles(keyringId, next)),
			expires: Math.min(this.now() + (body.expires_in ?? 3599) * 1000, grantExpiresOf(credential)),
		};
	}

	async toAuth(credential: OAuthCredential): Promise<{ headers: Record<string, string> }> {
		this.assertGrantActive(credential);
		const secrets = await this.readSecrets(keyringIdOf(credential));
		return { headers: { Authorization: `Bearer ${secrets.access}` } };
	}

	/** Sign-out: forget the keyring entry. Google offers no confirmed revocation for DPoP-bound grants. */
	async revoke(credential: OAuthCredential): Promise<OAuthRevocationResult> {
		const keyringId = credential.keyringId;
		if (typeof keyringId === "string") await this.secrets.delete(KEYRING_PREFIX + keyringId);
		return { status: "remote_revocation_unconfirmed" };
	}

	private assertGrantActive(credential: OAuthCredential): void {
		if (this.now() >= grantExpiresOf(credential)) {
			throw new GooglePerUserQuotaSignInRequiredError("refresh_token_expired", GRANT_ENDED);
		}
	}

	private async readSecrets(keyringId: string): Promise<KeyringSecrets> {
		const raw = await this.secrets.get(KEYRING_PREFIX + keyringId);
		let secrets: Partial<KeyringSecrets> | undefined;
		try {
			secrets = raw ? (JSON.parse(raw) as Partial<KeyringSecrets>) : undefined;
		} catch {
			secrets = undefined;
		}
		const key = secrets?.dpopKey;
		const keyOk = [key?.kty, key?.crv, key?.x, key?.y, key?.d].every((field) => typeof field === "string");
		if (typeof secrets?.access !== "string" || typeof secrets.refresh !== "string" || !keyOk) {
			throw new GooglePerUserQuotaSignInRequiredError("invalid_refresh_token", SIGN_IN_AGAIN);
		}
		return secrets as KeyringSecrets;
	}

	private async writeSecrets(keyringId: string, secrets: KeyringSecrets): Promise<void> {
		try {
			await this.secrets.set(KEYRING_PREFIX + keyringId, JSON.stringify(secrets));
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(`Could not save the Google AI Ultra plan sign-in to the OS keyring: ${reason}`, {
				cause: error,
			});
		}
	}

	/**
	 * POST to the token endpoint with a DPoP proof. Two rejections are retried once each, in either order: a missing
	 * or stale nonce (\`use_dpop_nonce\` with a fresh \`DPoP-Nonce\`), and a local clock ahead of Google's
	 * (\`invalid_dpop_proof\`; the retry takes the proof time from the \`Date\` header).
	 */
	private async requestToken(
		params: Record<string, string>,
		dpopKey: EcPrivateJwk,
		jti: () => string,
		initialNonce: string | undefined,
		signal: AbortSignal | undefined,
	): Promise<TokenResult> {
		const claims: { nonce?: string; iat?: number } = initialNonce ? { nonce: initialNonce } : {};
		let result = await this.postToken(params, await this.createProof(dpopKey, { jti: jti(), ...claims }), signal);
		for (let retry = 0; retry < 2; retry++) {
			if (result.body.error === "use_dpop_nonce" && result.nonce && claims.nonce !== result.nonce) {
				claims.nonce = result.nonce;
			} else if (result.body.error === "invalid_dpop_proof" && claims.iat === undefined && result.serverTime) {
				claims.iat = result.serverTime;
			} else {
				break;
			}
			result = await this.postToken(params, await this.createProof(dpopKey, { jti: jti(), ...claims }), signal);
		}
		// Keep the newest nonce, else the one the successful request used.
		return { ...result, nonce: result.nonce ?? claims.nonce };
	}

	/** Sign a DPoP proof. WebCrypto ECDSA signatures are raw R||S (64 bytes), the format Google requires. */
	private async createProof(
		key: EcPrivateJwk,
		claims: { jti: string; nonce?: string; iat?: number },
	): Promise<string> {
		const { kty, crv, x, y } = key;
		const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
		const { iat = Math.floor(this.now() / 1000), ...rest } = claims;
		const payload = { ...rest, htm: "POST", htu: this.endpoints.tokenUrl, iat };
		const input = `${base64url(new TextEncoder().encode(JSON.stringify(header)))}.${base64url(new TextEncoder().encode(JSON.stringify(payload)))}`;
		const signingKey = await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, [
			"sign",
		]);
		const signature = await crypto.subtle.sign(
			{ name: "ECDSA", hash: "SHA-256" },
			signingKey,
			new TextEncoder().encode(input),
		);
		return `${input}.${base64url(signature)}`;
	}

	private async postToken(
		params: Record<string, string>,
		dpop: string,
		signal: AbortSignal | undefined,
	): Promise<TokenResult> {
		const timeout = AbortSignal.timeout(TOKEN_TIMEOUT_MS);
		const response = await fetch(this.endpoints.tokenUrl, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", DPoP: dpop },
			body: new URLSearchParams({
				...params,
				client_id: this.client.clientId,
				client_secret: this.client.clientSecret,
			}),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		const text = await response.text();
		let body: TokenResponse;
		try {
			body = JSON.parse(text) as TokenResponse;
		} catch {
			body = { error: `HTTP ${response.status}` };
		}
		const serverTime = Date.parse(response.headers.get("date") ?? "");
		return {
			status: response.status,
			body,
			nonce: response.headers.get("dpop-nonce") ?? undefined,
			serverTime: Number.isNaN(serverTime) ? undefined : Math.floor(serverTime / 1000),
		};
	}
}

/** The token endpoint's own error code and description; never token material. */
function tokenErrorText(prefix: string, status: number, body: TokenResponse): string {
	return `${prefix}: ${status} ${body.error ?? ""} ${body.error_description ?? ""}`.trim();
}

function keyringIdOf(credential: OAuthCredential): string {
	if (typeof credential.keyringId !== "string" || !credential.keyringId) {
		throw new GooglePerUserQuotaSignInRequiredError("invalid_refresh_token", SIGN_IN_AGAIN);
	}
	return credential.keyringId;
}

function grantExpiresOf(credential: OAuthCredential): number {
	return typeof credential.grantExpires === "number" ? credential.grantExpires : 0;
}

/** Opaque, non-secret stand-ins for the tokens: they name the keyring entry and change whenever a token does. */
async function handles(keyringId: string, secrets: KeyringSecrets): Promise<{ access: string; refresh: string }> {
	const fingerprint = async (token: string) => (await sha256(token)).slice(0, 16);
	return {
		access: `keyring:${keyringId}:${await fingerprint(secrets.access)}`,
		refresh: `keyring:${keyringId}:${await fingerprint(secrets.refresh)}`,
	};
}

/** The Google per-user quota sign-in for the host app's own Google client. */
export function createGooglePerUserQuotaOAuth(options: GooglePerUserQuotaOAuthOptions): OAuthAuth {
	const flow = new GooglePerUserQuotaFlow(options);
	return {
		name: NAME,
		isSubscription: true,
		loginLabel: "Sign in with Google (AI Ultra plan)",
		login: (interaction) => flow.login(interaction),
		refresh: (credential, signal) => flow.refresh(credential, signal),
		revoke: (credential) => flow.revoke(credential),
		toAuth: (credential) => flow.toAuth(credential),
	};
}
