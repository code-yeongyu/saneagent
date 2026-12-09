/**
 * Cursor OAuth flow (Cursor Pro/Ultra/Teams subscription).
 *
 * Cursor uses a browser deep-link + poll handshake instead of a device-code
 * or loopback-callback grant: the CLI opens
 * `https://cursor.com/loginDeepControl` with a PKCE S256 challenge and a
 * request uuid, the user approves the login in the browser, and the CLI
 * polls `https://api2.cursor.sh/auth/poll` with the uuid and PKCE verifier
 * until the tokens are released. Refresh renews the login session the way
 * the Cursor CLI does (`refresh_token` grant to `oauth/token`); a dashboard
 * user API key (`crsr_...`) still trades at `auth/exchange_user_api_key`.
 */

import { OAuthReauthorizationRequiredError, OAuthTokenEndpointError } from "../../utils/oauth-refresh-error.ts";
import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";
import { generatePKCE } from "./pkce.ts";

const CURSOR_LOGIN_URL = "https://cursor.com/loginDeepControl";
const CURSOR_POLL_URL = "https://api2.cursor.sh/auth/poll";
const CURSOR_REFRESH_URL = "https://api2.cursor.sh/auth/exchange_user_api_key";
const CURSOR_TOKEN_URL = "https://api2.cursor.sh/oauth/token";
/**
 * OAuth client the Cursor CLI renews its login session with. This provider logs in through the CLI's deep-control
 * flow (`redirectTarget=cli`), and a refresh must present the client the token was issued to: the official CLI
 * sends `client_id: "cli"` to `oauth/token` (the IDE's client id is not part of the CLI).
 */
const CURSOR_CLIENT_ID = "cli";
/** A DPoP-bound refresh token from a newer CLI login: it renews only with that CLI's DPoP signer. */
const DPOP_BOUND_REFRESH_PREFIX = "session_rt_";

const POLL_INITIAL_INTERVAL_MS = 1000;
const POLL_MAX_INTERVAL_MS = 10_000;
const POLL_BACKOFF_MULTIPLIER = 1.2;
// ~24 minutes of wall-clock budget once the interval has backed off to its cap.
const POLL_MAX_ATTEMPTS = 150;
// Transient failures (network errors, 5xx) are tolerated while the user is
// still completing the browser step; a pending poll resets the counter.
const POLL_MAX_CONSECUTIVE_TRANSIENT_FAILURES = 3;
// Refresh slightly before the JWT `exp` so a token cannot die mid-request.
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
const CANCEL_MESSAGE = "Login cancelled";

type JsonObject = Record<string, unknown>;

function requiredString(body: JsonObject, field: string): string {
	const value = body[field];
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Invalid Cursor OAuth response field: ${field}`);
	}
	return value;
}

/**
 * Builds a safe error detail from a Cursor error response: HTTP status plus
 * any short server-provided error strings. Never echoes the raw body, which
 * could carry token material into logs.
 */
function describeFailure(status: number, body: JsonObject | undefined): string {
	const detail = [body?.error, body?.error_description, body?.message]
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.join(": ");
	return `HTTP ${status}${detail ? `: ${detail}` : ""}`;
}

async function readJsonBody(response: Response): Promise<JsonObject | undefined> {
	try {
		const parsed: unknown = await response.json();
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : undefined;
	} catch {
		return undefined;
	}
}

function decodeJwtPayload(token: string): JsonObject | undefined {
	const parts = token.split(".");
	const payload = parts.length === 3 ? parts[1] : undefined;
	if (!payload) return undefined;
	try {
		const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
		const parsed: unknown = JSON.parse(atob(padded));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Cursor's poll/refresh responses carry no `expires_in`; the access token is
 * a JWT whose `exp` claim is authoritative. Tokens without a readable `exp`
 * get a conservative one-hour lifetime.
 */
function accessTokenExpiry(accessToken: string, now: number): number {
	const exp = decodeJwtPayload(accessToken)?.exp;
	if (typeof exp === "number" && Number.isFinite(exp) && exp * 1000 > now) {
		return exp * 1000 - REFRESH_SKEW_MS;
	}
	return now + DEFAULT_TOKEN_LIFETIME_MS - REFRESH_SKEW_MS;
}

function credentialFromTokens(accessToken: string, refreshToken: string): OAuthCredential {
	return {
		type: "oauth",
		access: accessToken,
		refresh: refreshToken,
		expires: accessTokenExpiry(accessToken, Date.now()),
	};
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error(CANCEL_MESSAGE));
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(new Error(CANCEL_MESSAGE));
		};
		const timeout = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function buildCursorLoginUrl(challenge: string, uuid: string): string {
	const url = new URL(CURSOR_LOGIN_URL);
	url.searchParams.set("challenge", challenge);
	url.searchParams.set("uuid", uuid);
	url.searchParams.set("mode", "login");
	url.searchParams.set("redirectTarget", "cli");
	return url.href;
}

/**
 * Polls the token release endpoint until the user approves the browser
 * request. 404 means "not released yet". Definitive rejections (400/401/403/
 * 410) fail immediately instead of being retried as if they were network
 * hiccups; 429 and other statuses back off without burning the transient
 * failure budget the way hard errors do.
 */
async function pollForTokens(uuid: string, verifier: string, signal: AbortSignal): Promise<OAuthCredential> {
	const pollUrl = new URL(CURSOR_POLL_URL);
	pollUrl.searchParams.set("uuid", uuid);
	pollUrl.searchParams.set("verifier", verifier);

	let intervalMs = POLL_INITIAL_INTERVAL_MS;
	let consecutiveTransientFailures = 0;

	for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
		await abortableSleep(intervalMs, signal);
		intervalMs = Math.min(intervalMs * POLL_BACKOFF_MULTIPLIER, POLL_MAX_INTERVAL_MS);

		let response: Response;
		try {
			response = await fetch(pollUrl.href, { headers: { Accept: "application/json" }, signal });
		} catch (error) {
			if (signal.aborted) throw new Error(CANCEL_MESSAGE);
			consecutiveTransientFailures++;
			if (consecutiveTransientFailures >= POLL_MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
				throw new Error(
					`Cursor login polling failed after repeated network errors: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			continue;
		}

		if (response.status === 404) {
			// Not approved yet; keep waiting.
			consecutiveTransientFailures = 0;
			continue;
		}

		if (response.ok) {
			const body = (await readJsonBody(response)) ?? {};
			return credentialFromTokens(requiredString(body, "accessToken"), requiredString(body, "refreshToken"));
		}

		if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 410) {
			const body = await readJsonBody(response);
			throw new Error(`Cursor login was rejected (${describeFailure(response.status, body)})`);
		}

		if (response.status === 429) {
			// Rate limited: the next capped-backoff wait already slows us down.
			continue;
		}

		consecutiveTransientFailures++;
		if (consecutiveTransientFailures >= POLL_MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
			const body = await readJsonBody(response);
			throw new Error(`Cursor login polling failed (${describeFailure(response.status, body)})`);
		}
	}

	throw new Error("Cursor login timed out waiting for browser approval");
}

async function loginCursor(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	interaction.signal.throwIfAborted();
	const { verifier, challenge } = await generatePKCE();
	const uuid = crypto.randomUUID();

	interaction.notify({
		type: "auth_url",
		url: buildCursorLoginUrl(challenge, uuid),
		instructions: "Approve the login request in your browser to connect your Cursor account.",
	});
	interaction.notify({ type: "progress", message: "Waiting for browser authentication..." });

	return pollForTokens(uuid, verifier, interaction.signal);
}

/**
 * Renews the stored credential. A login session renews through the CLI's
 * `refresh_token` grant; a dashboard user API key (`crsr_...`) is a
 * different credential and still trades at the key exchange. Cursor may
 * omit or rotate the refresh token in the response; an omitted token keeps
 * the previous one so a non-rotating server cannot strand the credential.
 */
async function refreshCursorCredential(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const refreshToken = credential.refresh;
	if (typeof refreshToken !== "string" || refreshToken.length === 0) {
		throw new Error("Cursor token refresh failed: no refresh token stored; run login again");
	}
	if (refreshToken.startsWith("crsr_")) {
		return refreshCursorDashboardKey(refreshToken, signal);
	}
	// This provider's login issues plain refresh tokens; a DPoP-bound one cannot renew through a plain grant.
	if (refreshToken.startsWith(DPOP_BOUND_REFRESH_PREFIX)) {
		throw new OAuthReauthorizationRequiredError("invalid_grant", 400);
	}
	return refreshCursorSession(refreshToken, signal);
}

/**
 * Renews a login session the way the Cursor CLI does: a `refresh_token`
 * grant to `oauth/token` with the CLI's OAuth client id (`cli`). The
 * response's `access_token` becomes the access credential; the stored
 * refresh token is kept unless the response rotates it (upstream
 * oh-my-pi f5b78e8: `refresh_token || refreshToken`). Cursor answers a session
 * it will not renew with 200 and `shouldLogout: true`; that is a
 * permanent re-login failure (`invalid_grant`), never a transient one.
 */
async function refreshCursorSession(refreshToken: string, signal: AbortSignal): Promise<OAuthCredential> {
	let response: Response;
	try {
		response = await fetch(CURSOR_TOKEN_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({
				grant_type: "refresh_token",
				client_id: CURSOR_CLIENT_ID,
				refresh_token: refreshToken,
			}),
			signal,
		});
	} catch (error) {
		if (signal.aborted) throw new Error("Cursor token refresh cancelled", { cause: signal.reason });
		throw error;
	}

	const body = await readJsonBody(response);
	if (!response.ok) {
		throw new OAuthTokenEndpointError(
			`Cursor token refresh failed (${describeFailure(response.status, body)})`,
			response.status,
		);
	}

	// Cursor answers a session it will not renew with 200, an empty token and `shouldLogout`.
	if (body?.shouldLogout === true) {
		throw new OAuthReauthorizationRequiredError("invalid_grant", response.status);
	}

	const access = requiredString(body ?? {}, "access_token");
	const rotated = body?.refresh_token;
	return {
		type: "oauth",
		access,
		refresh: typeof rotated === "string" && rotated.length > 0 ? rotated : refreshToken,
		expires: accessTokenExpiry(access, Date.now()),
	};
}

/**
 * Exchanges a dashboard user API key for a fresh session JWT. The key
 * exchange answers camelCase tokens, unlike the session token endpoint.
 */
async function refreshCursorDashboardKey(refreshToken: string, signal: AbortSignal): Promise<OAuthCredential> {
	let response: Response;
	try {
		response = await fetch(CURSOR_REFRESH_URL, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${refreshToken}`,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: "{}",
			signal,
		});
	} catch (error) {
		if (signal.aborted) throw new Error("Cursor token refresh cancelled", { cause: signal.reason });
		throw error;
	}

	const body = await readJsonBody(response);
	if (!response.ok) {
		throw new OAuthTokenEndpointError(
			`Cursor token refresh failed (${describeFailure(response.status, body)})`,
			response.status,
		);
	}

	const access = requiredString(body ?? {}, "accessToken");
	const rotated = body?.refreshToken;
	return {
		type: "oauth",
		access,
		refresh: typeof rotated === "string" && rotated.length > 0 ? rotated : refreshToken,
		expires: accessTokenExpiry(access, Date.now()),
	};
}

export const cursorOAuth: OAuthAuth = {
	name: "Cursor (Pro/Ultra/Teams)",
	isSubscription: true,
	loginLabel: "Sign in with Cursor",
	login: loginCursor,
	refresh: refreshCursorCredential,

	async toAuth(credential) {
		return { apiKey: credential.access };
	},
};
