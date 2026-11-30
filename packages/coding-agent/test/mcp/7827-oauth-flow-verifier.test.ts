import { afterEach, describe, expect, it } from "vitest";
import {
	type AuthCommandDeps,
	runAuth,
	runAuthComplete,
	runAuthStart,
} from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import { beginAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { McpRefreshManager } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { agentDir, cleanups, followAuthorize, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

// Regression: senpi#7827. Every connect that meets a 401 without a token runs the SDK authorization start, which
// saves a fresh PKCE verifier. The verifier lived in the one record all sessions share, so a connect from any other
// session (or a reconnect in this one) between the authorize request and the code exchange replaced the verifier the
// code was bound to, and the exchange failed as "authorization code was rejected or expired". The fixture runs in
// exact-matching mode: a code is redeemable only by the client and the redirect URI it was issued to, and a refresh
// token only by its client, as League/Passport-style authorization servers enforce.

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

// What a background connect does on a token-less 401 (audit D-11): its provider only refreshes, so the
// authorization start ends in needs_auth without touching the flow's verifier or client.
async function backgroundConnect(deps: AuthCommandDeps): Promise<void> {
	const plan = resolveServerAuth({ agentDir: deps.agentDir, config: deps.config, serverName: deps.serverName });
	if (plan.provider === undefined) throw new Error("no OAuth provider");
	await expect(beginAuthorization(plan.provider)).rejects.toMatchObject({ oauthKind: "needs_auth" });
}

async function strictHarness(oauth?: { callbackPort: number }) {
	const fixture = await idp(["--strict-redirect"]);
	const harness = makeHarness(await agentDir(), fixture.mcpUrl, oauth === undefined ? {} : { oauth });
	return { fixture, ...harness };
}

describe("an OAuth sign-in redeems its code with the verifier and client it authorized with (senpi#7827)", () => {
	it("/mcp auth completes when another connect starts an authorization while the user approves", async () => {
		// Given: a background connect already met the 401.
		const { fixture, deps, store } = await strictHarness();
		await backgroundConnect(deps);

		// When: /mcp auth opens the browser and, while the user approves, another connect meets the 401.
		let opened!: (url: URL) => void;
		const authorizeUrl = new Promise<URL>((resolve) => {
			opened = resolve;
		});
		deps.openBrowser = async (url) => {
			await backgroundConnect(deps);
			opened(url);
		};
		const auth = runAuth(deps);
		const location = await followAuthorize((await authorizeUrl).toString());
		await fetch(location);
		await auth;

		// Then: the code exchange succeeds and the flow's own client becomes the signed-in client.
		const registrations = (await fixture.getLog()).registrations;
		expect(store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
		expect(store.read()?.clientInfo?.client_id).toBe(registrations.at(-1)?.clientId);
		expect(store.read()?.pendingClientInfo).toBeUndefined();

		// Then: a background refresh presents the refresh token with the client it was issued to.
		await store.update((current) => ({ ...current, expiresAt: 0 }));
		const background = resolveServerAuth({ agentDir: deps.agentDir, config: deps.config, serverName: "fix" });
		if (background.provider === undefined) throw new Error("no OAuth provider");
		expect((await new McpRefreshManager(background.provider).refresh()).access_token).toMatch(/^SENTINEL_AT_/);
	});

	it("/mcp auth-complete succeeds after a connect started another authorization since /mcp auth-start", async () => {
		// Given: the paste flow printed its authorize URL.
		const { deps, store } = await strictHarness();
		const url = await runAuthStart(deps);

		// When: another connect meets the 401 before the user pastes the redirect back.
		await backgroundConnect(deps);
		await runAuthComplete(deps, await followAuthorize(url));

		// Then: the exchange used the paste flow's own verifier.
		expect(store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("/mcp auth-start authorizes with the configured callback port instead of port 0", async () => {
		// Given: a server configured with a fixed OAuth callback port and dynamic registration.
		const { fixture, deps, store } = await strictHarness({ callbackPort: 47_811 });

		// When: the paste flow starts and completes.
		const url = new URL(await runAuthStart(deps));
		await runAuthComplete(deps, await followAuthorize(url.toString()));

		// Then: the client was registered for, and authorized with, the configured port.
		const expected = "http://127.0.0.1:47811/callback";
		expect(url.searchParams.get("redirect_uri")).toBe(expected);
		expect((await fixture.getLog()).registrations.map((entry) => entry.redirectUris)).toEqual([[expected]]);
		expect(store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("a refused code exchange reports the authorization server's error and drops the spent verifier", async () => {
		// Given: a paste flow whose redirect carries a code the server never issued.
		const { deps, store } = await strictHarness();
		const url = new URL(await runAuthStart(deps));
		const forged = `${url.searchParams.get("redirect_uri")}?code=not-a-code&state=${url.searchParams.get("state")}`;

		// When/Then: the failure names the server's error code and description, with restart guidance.
		await expect(runAuthComplete(deps, forged)).rejects.toThrow(
			/invalid_grant: authorization code invalid or used.*\/mcp auth-start fix/,
		);
		expect(store.read()?.codeVerifier).toBeUndefined();
		expect(store.read()?.accessToken).toBeUndefined();
	});
});
