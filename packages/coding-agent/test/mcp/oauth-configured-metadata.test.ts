import { afterEach, describe, expect, it } from "vitest";
import { runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { agentDir, cleanups, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";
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
});
