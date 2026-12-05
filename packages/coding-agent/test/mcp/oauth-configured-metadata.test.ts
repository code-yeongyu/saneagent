import { afterEach, describe, expect, it } from "vitest";
import { runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import { agentDir, cleanups, followAuthorize, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";
import type { IdpFixture } from "./fixtures/spawn-idp.ts";

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

// Config contract `oauth.authServerMetadataUrl` (audit D-13): the configured authorization server metadata document
// replaces protected-resource and well-known discovery, for servers whose discovery is missing or broken. The
// fixture's `--no-discovery` answers 404 on every well-known path and serves the document at `/as-metadata`.

async function startWith(fixture: IdpFixture, authServerMetadataUrl: string): Promise<string> {
	// Variable, not a literal: makeHarness takes the declared config type.
	const oauth = { flow: "code" as const, authServerMetadataUrl };
	return runAuthStart(makeHarness(await agentDir(), fixture.mcpUrl, { oauth }).deps);
}

async function wellKnownRequests(fixture: IdpFixture): Promise<string[]> {
	return (await fixture.getLog()).requests
		.filter((entry) => entry.path.startsWith("/.well-known/"))
		.map((entry) => entry.path);
}

describe("mcp oauth.authServerMetadataUrl (audit D-13)", () => {
	it("builds the authorization URL from the configured document without any well-known lookup", async () => {
		const fixture = await idp(["--no-discovery"]);

		const url = new URL(await startWith(fixture, `${fixture.baseUrl}/as-metadata`));

		expect(`${url.origin}${url.pathname}`).toBe(`${fixture.baseUrl}/authorize`);
		expect((await fixture.getLog()).discoveryHits).toBe(1);
		expect(await wellKnownRequests(fixture)).toEqual([]);
	});

	it("refuses a configured document over http off loopback before any request", async () => {
		const fixture = await idp(["--no-discovery"]);

		await expect(startWith(fixture, "http://example.com/meta.json")).rejects.toMatchObject({
			name: "OAuthFlowError",
			terminal: true,
		});
		const log = await fixture.getLog();
		expect(log.discoveryHits).toBe(0);
		expect(log.registerHits).toBe(0);
	});

	it("still refuses a configured document that does not list S256 (D-15)", async () => {
		const fixture = await idp(["--no-discovery", "--no-s256"]);

		await expect(startWith(fixture, `${fixture.baseUrl}/as-metadata`)).rejects.toMatchObject({
			oauthKind: "s256_unsupported",
		});
		expect((await fixture.getLog()).registerHits).toBe(0);
	});

	it("binds a sign-in to the configured document: a changed setting withholds the grant and never refreshes it", async () => {
		const fixture = await idp(["--no-discovery"]);
		const dir = await agentDir();
		const signedIn = makeHarness(dir, fixture.mcpUrl, {
			oauth: { flow: "code" as const, authServerMetadataUrl: `${fixture.baseUrl}/as-metadata` },
		});
		await runAuthComplete(signedIn.deps, await followAuthorize(await runAuthStart(signedIn.deps)));
		expect(signedIn.store.read()?.refreshToken).toMatch(/^SENTINEL_RT_/);

		// Same issuer, another document URL: the setting changed, so the grant made under the old one is not reused.
		const changed = {
			...signedIn.deps.config,
			oauth: { flow: "code" as const, authServerMetadataUrl: `${fixture.baseUrl}/as-metadata-alt` },
		};
		const plan = resolveServerAuth({ agentDir: dir, config: changed, serverName: "fix" });

		expect(plan.provider?.tokens()).toBeUndefined();
		await expect(plan.refresh?.refresh()).rejects.toMatchObject({ oauthKind: "needs_auth" });
		const refreshes = (await fixture.getLog()).requests.filter((entry) => entry.grantType === "refresh_token");
		expect(refreshes).toEqual([]);
	});
});
