// D-19: what a refused refresh means for the stored sign-in follows the RFC 6749 section 5.2 error code: a spent
// grant loses its tokens and keeps the registered client, a refused client goes with its grant, any other refusal asks
// for a new sign-in and keeps the record, and only temporary failures are retried.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { beginAuthorization, completeAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpRefreshManager } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { isMcpNeedsAuthError } from "../../src/core/extensions/builtin/mcp/needs-auth.ts";
import { type IdpFixture, spawnOAuthIdp } from "./fixtures/spawn-idp.ts";
import { nearExpiry } from "./fixtures/oauth-expiry.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Signed in through dynamic registration, so the record holds a registered client and a discovery record, with an
// access token close enough to expiry that the next use refreshes it.
async function signedInNearExpiry(
	tokenError: string,
): Promise<{ fixture: IdpFixture; store: McpTokenStore; manager: McpRefreshManager }> {
	const fixture = await spawnOAuthIdp([`--token-error=${tokenError}`]);
	cleanups.push(fixture.cleanup);
	const agentDir = await mkdtemp(join(tmpdir(), "mcp-refresh-class-"));
	cleanups.push(() => rm(agentDir, { force: true, recursive: true }));
	const store = new McpTokenStore({ agentDir, serverName: "fix", serverUrl: fixture.mcpUrl });
	const provider = new McpOAuthProvider({
		serverName: "fix",
		serverUrl: fixture.mcpUrl,
		store,
		redirectUrl: "http://127.0.0.1:8123/callback",
	});
	const begin = await beginAuthorization(provider);
	if (begin.authorizationUrl === undefined) throw new Error("no authorization URL");
	const authorize = await fetch(begin.authorizationUrl, { redirect: "manual" });
	await completeAuthorization(provider, authorize.headers.get("location") ?? "");
	await store.update((record) => (record === undefined ? undefined : { ...record, ...nearExpiry() }));
	return { fixture, store, manager: new McpRefreshManager(provider, { retryDelayMs: 0 }) };
}

async function refreshRequests(fixture: IdpFixture): Promise<number> {
	return (await fixture.getLog()).requests.filter((entry) => entry.grantType === "refresh_token").length;
}

async function refreshFailure(manager: McpRefreshManager): Promise<unknown> {
	return manager.ensureFresh().then(
		() => undefined,
		(error: unknown) => error,
	);
}

describe("refresh failure classes (D-19)", () => {
	it.each(["invalid_grant", "invalid_token"])(
		"%s drops the grant's tokens and keeps the client registration",
		async (code) => {
			const { store, manager } = await signedInNearExpiry(code);
			const before = store.read();

			const failure = await refreshFailure(manager);

			expect(failure).toMatchObject({ oauthKind: "invalid_grant", terminal: true, oauthError: code });
			const after = store.read();
			expect(after?.accessToken).toBeUndefined();
			expect(after?.refreshToken).toBeUndefined();
			expect(after?.clientInfo).toEqual(before?.clientInfo);
			expect(after?.discoveryState).toEqual(before?.discoveryState);
		},
	);

	it.each(["invalid_client", "unauthorized_client"])(
		"%s drops the tokens and the client registration, keeps discovery",
		async (code) => {
			const { store, manager } = await signedInNearExpiry(code);
			const before = store.read();

			const failure = await refreshFailure(manager);

			expect(failure).toMatchObject({ oauthKind: "needs_auth", terminal: true, oauthError: code });
			const after = store.read();
			expect(after?.accessToken).toBeUndefined();
			expect(after?.refreshToken).toBeUndefined();
			expect(after?.clientInfo).toBeUndefined();
			expect(after?.discoveryState).toEqual(before?.discoveryState);
		},
	);

	it.each(["invalid_target", "invalid_scope", "invalid_request", "unsupported_grant_type"])(
		"%s asks for a new sign-in and leaves the record as it was",
		async (code) => {
			const { fixture, store, manager } = await signedInNearExpiry(code);
			const before = store.read();

			const failure = await refreshFailure(manager);

			expect(isMcpNeedsAuthError(failure)).toBe(true);
			expect(failure).toMatchObject({ oauthKind: "needs_auth", oauthError: code });
			expect(store.read()).toEqual(before);
			expect(await refreshRequests(fixture)).toBe(1);
		},
	);

	it("a 503 is retried in the lock, then reported as transient with the record unchanged", async () => {
		const { fixture, store, manager } = await signedInNearExpiry("temporarily_unavailable:503");
		const before = store.read();

		const failure = await refreshFailure(manager);

		expect(failure).toMatchObject({ oauthKind: "transient", terminal: false, retriable: true });
		expect(isMcpNeedsAuthError(failure)).toBe(false);
		expect(store.read()).toEqual(before);
		expect(await refreshRequests(fixture)).toBe(3);
	});
});
