import { afterEach, describe, expect, it } from "vitest";
import { beginAuthorization, finishAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpRefreshManager } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { agentDir, cleanups } from "./fixtures/oauth-headless-harness.ts";
import {
	AS_ISSUER,
	MCP_URL,
	NEW_AS_ISSUER,
	type ProtectedResource,
	type ProtectedResourceState,
	protectedResource,
} from "./fixtures/oauth-protected-resource.ts";

// D-02 storage contract (MCP authorization server discovery; senpi#2940 issuer binding): a refresh deletes the stored
// sign-in only when a successfully fetched metadata document names another authorization server. An unreachable
// metadata URL is a retriable failure that keeps the record byte-identical, and a cached discovery record is used
// without any metadata request. The authorization server here is on another origin than the MCP server.

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function staleSignIn(
	fixture: ProtectedResource,
	keepDiscovery: boolean,
): Promise<{ provider: McpOAuthProvider; store: McpTokenStore; refresh: McpRefreshManager }> {
	const store = new McpTokenStore({ agentDir: await agentDir(), serverName: "ref", serverUrl: MCP_URL });
	const provider = new McpOAuthProvider({
		serverName: "ref",
		serverUrl: MCP_URL,
		store,
		clientId: "static-client",
		redirectUrl: "http://127.0.0.1:8123/callback",
	});
	await beginAuthorization(provider, { fetchFn: fixture.fetchFn });
	await finishAuthorization(provider, "code-1", { fetchFn: fixture.fetchFn });
	await store.update((current) => ({
		...current,
		expiresAt: 0,
		...(keepDiscovery ? {} : { discoveryState: undefined }),
	}));
	fixture.requests.splice(0);
	return { provider, store, refresh: new McpRefreshManager(provider, { fetchFn: fixture.fetchFn }) };
}

describe("a refresh keeps the sign-in unless the resource server names another authorization server (D-02)", () => {
	it.each<[string, Partial<ProtectedResourceState>]>([
		["a network error", { prmFault: "network" }],
		["a 503", { prmFault: 503 }],
	])(
		"#given no discovery record #when the metadata lookup meets %s #then the refresh fails retriably and the record is unchanged",
		async (_case, fault) => {
			const fixture = protectedResource();
			const { store, refresh } = await staleSignIn(fixture, false);
			const before = store.read();
			Object.assign(fixture.state, fault);

			await expect(refresh.ensureFresh()).rejects.toMatchObject({
				oauthKind: "transient",
				retriable: true,
				terminal: false,
			});

			expect(store.read()).toEqual(before);
			expect(fixture.tokenRequests("refresh_token")).toEqual([]);
		},
	);

	it("#given a cached discovery record #when every metadata URL fails #then the refresh succeeds and the token request is the only request", async () => {
		const fixture = protectedResource();
		const { store, refresh } = await staleSignIn(fixture, true);
		fixture.state.prmFault = "network";

		const tokens = await refresh.ensureFresh();

		expect(tokens?.access_token).toBe("AT_2");
		expect(fixture.requests.map((entry) => `${entry.method} ${entry.url.href}`)).toEqual([`POST ${AS_ISSUER}/token`]);
		expect(store.read()?.issuer).toBe(AS_ISSUER);
	});

	it("#given the fetched metadata now names another authorization server #then the sign-in is cleared and needs a new one", async () => {
		const fixture = protectedResource();
		const { store, refresh } = await staleSignIn(fixture, false);
		fixture.state.prmIssuer = NEW_AS_ISSUER;

		await expect(refresh.ensureFresh()).rejects.toMatchObject({ oauthKind: "needs_auth", terminal: true });

		expect(store.read()).toBeUndefined();
	});

	it("#given every metadata URL answers 404 #then sign-in is needed but the grant from another origin is kept", async () => {
		const fixture = protectedResource();
		const { store, refresh } = await staleSignIn(fixture, false);
		const before = store.read();
		fixture.state.prmLocation = "challenge-only";

		await expect(refresh.ensureFresh()).rejects.toMatchObject({ oauthKind: "needs_auth" });

		expect(store.read()).toEqual(before);
		expect(fixture.tokenRequests("refresh_token")).toEqual([]);
	});
});
