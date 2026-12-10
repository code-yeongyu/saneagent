import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createGooglePerUserQuotaOAuth,
	GOOGLE_PER_USER_QUOTA_GRANT_LIFETIME_MS,
	GOOGLE_PER_USER_QUOTA_SCOPES,
} from "../src/auth/oauth/google-per-user-quota.ts";
import type { SecretStore } from "../src/auth/secret-store.ts";
import type { AuthEvent, OAuthCredential, ProviderAuthInteraction } from "../src/auth/types.ts";
import { OAuthReauthorizationRequiredError } from "../src/utils/oauth-refresh-error.ts";

// senpi#8485: Google per-user quota sign-in (Google AI Ultra plan). Every value below is fake; no real client exists here.
const CLIENT = { clientId: "fake-client-id.example.invalid", clientSecret: "fake-client-secret" };
const START = Date.UTC(2026, 11, 10, 0, 0, 0);
const encoder = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
	return Buffer.from(new Uint8Array(bytes)).toString("base64url");
}

function decodeJson(part: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

function idToken(claims: Record<string, unknown>): string {
	return [
		b64url(encoder.encode(JSON.stringify({ alg: "none" }))),
		b64url(encoder.encode(JSON.stringify(claims))),
		"x",
	].join(".");
}

interface DpopProof {
	header: Record<string, unknown>;
	payload: Record<string, unknown>;
	signatureBytes: number;
	verified: boolean;
}

async function readProof(proof: string): Promise<DpopProof> {
	const [header, payload, signature] = proof.split(".");
	const parsedHeader = decodeJson(header);
	const key = await crypto.subtle.importKey(
		"jwk",
		parsedHeader.jwk as JsonWebKey,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["verify"],
	);
	const signatureBuffer = Buffer.from(signature, "base64url");
	const verified = await crypto.subtle.verify(
		{ name: "ECDSA", hash: "SHA-256" },
		key,
		signatureBuffer,
		encoder.encode(header + "." + payload),
	);
	return { header: parsedHeader, payload: decodeJson(payload), signatureBytes: signatureBuffer.length, verified };
}

interface TokenRequest {
	params: URLSearchParams;
	proof: DpopProof;
}

type TokenReply = { status: number; body: Record<string, unknown>; headers?: Record<string, string> };

/** Local token endpoint. Each request is answered by the next scripted reply, else by \`defaultReply\`. */
class MockTokenEndpoint {
	readonly requests: TokenRequest[] = [];
	readonly replies: Array<(request: TokenRequest) => TokenReply> = [];
	nonce = "";
	scope = GOOGLE_PER_USER_QUOTA_SCOPES;
	issued = 0;
	private server: Server | undefined;
	url = "";

	async start(): Promise<void> {
		this.server = createServer((req, res) => void this.handle(req, res));
		await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
		this.url = "http://127.0.0.1:" + (this.server.address() as AddressInfo).port + "/token";
	}

	async stop(): Promise<void> {
		await new Promise<void>((resolve) => this.server?.close(() => resolve()));
	}

	defaultReply(request: TokenRequest): TokenReply {
		this.issued += 1;
		const access = "access-token-" + this.issued;
		if (request.params.get("grant_type") === "refresh_token") {
			return { status: 200, body: { access_token: access, expires_in: 3599, token_type: "Bearer" } };
		}
		return {
			status: 200,
			body: {
				access_token: access,
				refresh_token: "refresh-token-secret",
				expires_in: 3599,
				scope: this.scope,
				token_type: "DPoP",
				id_token: idToken({
					iss: "https://accounts.google.com",
					aud: CLIENT.clientId,
					sub: "subject-1",
					email: "user@example.com",
					nonce: this.nonce,
					exp: Math.floor(START / 1000) + 3600,
				}),
			},
		};
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const request: TokenRequest = {
			params: new URLSearchParams(raw),
			proof: await readProof(String(req.headers.dpop ?? "")),
		};
		this.requests.push(request);
		const reply = (this.replies.shift() ?? ((r: TokenRequest) => this.defaultReply(r)))(request);
		res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
		res.end(JSON.stringify(reply.body));
	}
}

class FakeKeyring implements SecretStore {
	readonly entries = new Map<string, string>();
	failWrites = false;
	async get(name: string): Promise<string | undefined> {
		return this.entries.get(name);
	}
	async set(name: string, value: string): Promise<void> {
		if (this.failWrites) throw new Error("no keyring daemon");
		this.entries.set(name, value);
	}
	async delete(name: string): Promise<void> {
		this.entries.delete(name);
	}
}

let token: MockTokenEndpoint;
let keyring: FakeKeyring;
let clock: number;

beforeEach(async () => {
	token = new MockTokenEndpoint();
	await token.start();
	keyring = new FakeKeyring();
	clock = START;
});

afterEach(async () => {
	await token.stop();
});

function oauth() {
	return createGooglePerUserQuotaOAuth({
		client: CLIENT,
		secretStore: keyring,
		endpoints: { authorizeUrl: "https://accounts.example.invalid/auth", tokenUrl: token.url },
		now: () => clock,
	});
}

interface Drive {
	events: AuthEvent[];
	authorize: Promise<URL>;
	interaction: ProviderAuthInteraction;
}

/** Interaction whose manual prompt stays open until the flow cancels it, unless \`pasted\` supplies the URL. */
function drive(pasted?: (authorize: URL) => string): Drive {
	const events: AuthEvent[] = [];
	let resolveAuthorize: (url: URL) => void = () => {};
	const authorize = new Promise<URL>((resolve) => {
		resolveAuthorize = resolve;
	});
	const interaction: ProviderAuthInteraction = {
		signal: new AbortController().signal,
		notify: (event) => {
			events.push(event);
			if (event.type === "auth_url") {
				const url = new URL(event.url);
				token.nonce = url.searchParams.get("nonce") ?? "";
				resolveAuthorize(url);
			}
		},
		prompt: (prompt) =>
			pasted
				? authorize.then(pasted)
				: new Promise<string>((_, reject) =>
						prompt.signal?.addEventListener("abort", () => reject(new Error("closed"))),
					),
	};
	return { events, authorize, interaction };
}

async function callback(authorize: URL, params: Record<string, string>): Promise<Response> {
	const url = new URL(authorize.searchParams.get("redirect_uri") ?? "");
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return fetch(url);
}

async function signIn(): Promise<{ credential: OAuthCredential; authorize: URL; events: AuthEvent[] }> {
	const { events, authorize, interaction } = drive();
	const login = oauth().login(interaction);
	const url = await authorize;
	expect((await callback(url, { code: "auth-code-1", state: url.searchParams.get("state") ?? "" })).status).toBe(200);
	return { credential: await login, authorize: url, events };
}

describe("Google per-user quota sign-in (senpi#8485)", () => {
	it("authorizes with PKCE S256, state, nonce and the quota scope on a loopback redirect, then shows the Unpaid Services notice", async () => {
		const { authorize, events } = await signIn();
		expect(authorize.origin + authorize.pathname).toBe("https://accounts.example.invalid/auth");
		expect(authorize.searchParams.get("client_id")).toBe(CLIENT.clientId);
		expect(authorize.searchParams.get("response_type")).toBe("code");
		expect(authorize.searchParams.get("scope")).toBe(
			"openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
		);
		expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
		expect(authorize.searchParams.get("state")?.length).toBeGreaterThanOrEqual(32);
		expect(authorize.searchParams.get("nonce")?.length).toBeGreaterThanOrEqual(32);
		expect(authorize.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);
		const urlIndex = events.findIndex((event) => event.type === "auth_url");
		const notice = events.findIndex(
			(event) => event.type === "info" && event.links?.some((link) => link.url.includes("unpaid-services")),
		);
		expect(notice).toBeGreaterThan(urlIndex);

		const [exchange] = token.requests;
		expect(exchange.params.get("grant_type")).toBe("authorization_code");
		expect(exchange.params.get("code")).toBe("auth-code-1");
		expect(exchange.params.get("redirect_uri")).toBe(authorize.searchParams.get("redirect_uri"));
		expect(exchange.params.get("client_id")).toBe(CLIENT.clientId);
		const verifier = exchange.params.get("code_verifier") ?? "";
		const challenge = b64url(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)));
		expect(challenge).toBe(authorize.searchParams.get("code_challenge"));
	});

	it("signs the code exchange with an ES256 DPoP proof whose jti is the code hash", async () => {
		await signIn();
		const { proof } = token.requests[0];
		expect(proof.verified).toBe(true);
		expect(proof.signatureBytes).toBe(64);
		expect(proof.header.typ).toBe("dpop+jwt");
		expect(proof.header.alg).toBe("ES256");
		expect(Object.keys(proof.header.jwk as object).sort()).toEqual(["crv", "kty", "x", "y"]);
		expect(proof.payload.htm).toBe("POST");
		expect(proof.payload.htu).toBe(token.url);
		expect(proof.payload.iat).toBe(START / 1000);
		expect(proof.payload.jti).toBe(b64url(await crypto.subtle.digest("SHA-256", encoder.encode("auth-code-1"))));
	});

	it("keeps tokens and the DPoP key in the keyring and only opaque handles in the credential", async () => {
		const { credential } = await signIn();
		const stored = JSON.stringify(credential);
		expect(stored).not.toContain("access-token-1");
		expect(stored).not.toContain("refresh-token-secret");
		expect(stored).not.toContain('"d"');
		expect(credential.access).toMatch(/^keyring:/);
		expect(credential.refresh).toMatch(/^keyring:/);
		expect(credential.subject).toBe("subject-1");
		const secrets = [...keyring.entries.values()].join("");
		expect(secrets).toContain("access-token-1");
		expect(secrets).toContain("refresh-token-secret");
		expect(await oauth().toAuth(credential)).toEqual({ headers: { Authorization: "Bearer access-token-1" } });
	});

	it("refuses a callback carrying another sign-in's state", async () => {
		const { authorize, interaction } = drive();
		const login = oauth().login(interaction);
		const url = await authorize;
		expect((await callback(url, { code: "forged", state: "someone-else" })).status).toBe(400);
		expect((await callback(url, { code: "auth-code-1", state: url.searchParams.get("state") ?? "" })).status).toBe(
			200,
		);
		await login;
		expect(token.requests.map((request) => request.params.get("code"))).toEqual(["auth-code-1"]);
	});

	it("refuses a pasted redirect URL whose state does not match", async () => {
		const { interaction } = drive((url) => url.searchParams.get("redirect_uri") + "?code=pasted&state=wrong");
		await expect(oauth().login(interaction)).rejects.toThrow(/state/i);
		expect(token.requests).toHaveLength(0);
	});

	it.each([
		["audience", { aud: "another-client" }],
		["nonce", { nonce: "replayed" }],
		["issuer", { iss: "https://accounts.example.invalid" }],
		["expiry", { exp: Math.floor(START / 1000) - 3600 }],
	])("rejects an ID token with a wrong %s and stores nothing", async (_, override) => {
		token.replies.push((request) => {
			const reply = token.defaultReply(request);
			const claims = decodeJson(String(reply.body.id_token).split(".")[1]);
			return { ...reply, body: { ...reply.body, id_token: idToken({ ...claims, ...override }) } };
		});
		const { authorize, interaction } = drive();
		const rejected = expect(oauth().login(interaction)).rejects.toThrow(/ID token/);
		const url = await authorize;
		await callback(url, { code: "auth-code-1", state: url.searchParams.get("state") ?? "" });
		await rejected;
		expect(keyring.entries.size).toBe(0);
	});

	it("rejects a grant without the per-user quota scope", async () => {
		token.scope = "openid email profile";
		const { authorize, interaction } = drive();
		const rejected = expect(oauth().login(interaction)).rejects.toThrow(/Google AI Ultra plan/);
		const url = await authorize;
		await callback(url, { code: "auth-code-1", state: url.searchParams.get("state") ?? "" });
		await rejected;
		expect(keyring.entries.size).toBe(0);
	});

	it("retries the code exchange once with the server's DPoP nonce", async () => {
		token.replies.push(() => ({
			status: 400,
			body: { error: "use_dpop_nonce" },
			headers: { "DPoP-Nonce": "nonce-1" },
		}));
		await signIn();
		expect(token.requests).toHaveLength(2);
		expect(token.requests[0].proof.payload.nonce).toBeUndefined();
		expect(token.requests[1].proof.payload.nonce).toBe("nonce-1");
		expect(token.requests[1].proof.payload.jti).toBe(token.requests[0].proof.payload.jti);
	});

	it("refreshes with a fresh DPoP proof, retries use_dpop_nonce, and keeps the new token in the keyring", async () => {
		const { credential } = await signIn();
		token.replies.push(() => ({
			status: 400,
			body: { error: "use_dpop_nonce" },
			headers: { "DPoP-Nonce": "nonce-r" },
		}));
		clock += 3_600_000;
		const refreshed = await oauth().refresh(credential, new AbortController().signal);
		const [first, second] = token.requests.slice(1);
		expect(first.params.get("grant_type")).toBe("refresh_token");
		expect(first.params.get("refresh_token")).toBe("refresh-token-secret");
		expect(first.proof.verified).toBe(true);
		expect(first.proof.payload.jti).not.toBe(token.requests[0].proof.payload.jti);
		expect(second.proof.payload.nonce).toBe("nonce-r");
		expect(second.proof.payload.jti).not.toBe(first.proof.payload.jti);
		expect(refreshed.expires).toBe(clock + 3599 * 1000);
		expect(refreshed.access).not.toBe(credential.access);
		expect(JSON.stringify(refreshed)).not.toContain("access-token-2");
		expect(await oauth().toAuth(refreshed)).toEqual({ headers: { Authorization: "Bearer access-token-2" } });

		// The stored nonce is sent first next time, so no extra round trip is needed.
		await oauth().refresh(refreshed, new AbortController().signal);
		expect(token.requests).toHaveLength(4);
		expect(token.requests[3].proof.payload.nonce).toBe("nonce-r");
	});

	it.each([
		["a successful exchange", [] as TokenReply[]],
		[
			"an exchange that first asked for a nonce",
			[{ status: 400, body: { error: "use_dpop_nonce" }, headers: { "DPoP-Nonce": "challenge-nonce" } }],
		],
	])("sends the nonce from %s with the first refresh", async (_, challenges) => {
		for (const challenge of challenges) token.replies.push(() => challenge);
		token.replies.push((request) => ({
			...token.defaultReply(request),
			headers: { "DPoP-Nonce": "exchange-nonce" },
		}));
		const { credential } = await signIn();
		await oauth().refresh(credential, new AbortController().signal);
		const refresh = token.requests.at(-1);
		expect(refresh?.params.get("grant_type")).toBe("refresh_token");
		expect(refresh?.proof.payload.nonce).toBe("exchange-nonce");
		expect(token.requests).toHaveLength(challenges.length + 2);
	});

	it("retries a refresh rejected for clock skew with the server time from the Date header", async () => {
		const { credential } = await signIn();
		const serverTime = new Date(START + 120_000);
		token.replies.push(() => ({
			status: 400,
			body: { error: "invalid_dpop_proof" },
			headers: { Date: serverTime.toUTCString() },
		}));
		await oauth().refresh(credential, new AbortController().signal);
		expect(token.requests[2].proof.payload.iat).toBe(serverTime.getTime() / 1000);
	});

	it("asks for a new sign-in when the refresh token is refused", async () => {
		const { credential } = await signIn();
		token.replies.push(() => ({ status: 400, body: { error: "invalid_grant" } }));
		const refresh = oauth().refresh(credential, new AbortController().signal);
		await expect(refresh).rejects.toBeInstanceOf(OAuthReauthorizationRequiredError);
		await expect(refresh).rejects.toThrow(/sign in again/i);
	});

	it("forces a new sign-in once the 7-day grant has ended, without calling Google", async () => {
		const { credential } = await signIn();
		expect(GOOGLE_PER_USER_QUOTA_GRANT_LIFETIME_MS).toBe(7 * 24 * 60 * 60 * 1000);
		clock = START + GOOGLE_PER_USER_QUOTA_GRANT_LIFETIME_MS;
		await expect(oauth().refresh(credential, new AbortController().signal)).rejects.toThrow(/7 days.*sign in again/i);
		await expect(oauth().toAuth(credential)).rejects.toThrow(/sign in again/i);
		expect(token.requests).toHaveLength(1);
	});

	it("asks for a new sign-in when the keyring entry is gone", async () => {
		const { credential } = await signIn();
		keyring.entries.clear();
		await expect(oauth().toAuth(credential)).rejects.toThrow(/sign in again/i);
		await expect(oauth().refresh(credential, new AbortController().signal)).rejects.toBeInstanceOf(
			OAuthReauthorizationRequiredError,
		);
	});

	it("fails the sign-in instead of writing tokens elsewhere when the keyring is unavailable", async () => {
		keyring.failWrites = true;
		const { authorize, interaction } = drive();
		const rejected = expect(oauth().login(interaction)).rejects.toThrow(/keyring/i);
		const url = await authorize;
		await callback(url, { code: "auth-code-1", state: url.searchParams.get("state") ?? "" });
		await rejected;
	});

	it("removes the keyring entry on sign-out", async () => {
		const { credential } = await signIn();
		expect(keyring.entries.size).toBe(1);
		await oauth().revoke?.(credential);
		expect(keyring.entries.size).toBe(0);
	});
});
