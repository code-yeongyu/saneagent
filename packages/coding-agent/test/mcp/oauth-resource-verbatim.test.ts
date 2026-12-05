import { afterEach, describe, expect, it } from "vitest";
import { runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import { agentDir, cleanups, followAuthorize, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

// D-04 protocol contract (RFC 8707, MCP spec 2026-07-28 Canonical Server URI): the resource indicator is sent exactly
// as the protected resource metadata spells it, on the authorization request, the code exchange and every refresh,
// against an authorization server that compares it byte for byte. A grant stored with the slash spelling stays valid.

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function signedIn() {
	const fixture = await idp(["--prm-resource=origin", "--require-resource=origin"]);
	const dir = await agentDir();
	const harness = makeHarness(dir, fixture.mcpUrl);
	const signIn = await runAuthStart(harness.deps)
		.then((url) => followAuthorize(url))
		.then((redirect) => runAuthComplete(harness.deps, redirect))
		.then(
			() => "signed in",
			(error: unknown) => String(error),
		);
	const refresh = async () => {
		await harness.store.update((current) => ({ ...current, expiresAt: 0 }));
		const plan = resolveServerAuth({ agentDir: dir, config: harness.deps.config, serverName: "fix" });
		return plan.refresh?.ensureFresh().then(
			() => "refreshed",
			(error: unknown) => String(error),
		);
	};
	return { fixture, harness, signIn, refresh };
}

describe("the resource indicator is sent as the metadata spells it (D-04)", () => {
	it("#given an origin-only metadata resource #then authorize, code exchange and refresh carry it without a trailing slash", async () => {
		const { fixture, signIn, refresh } = await signedIn();
		const refreshed = await refresh();

		const log = await fixture.getLog();
		expect({
			signIn,
			refreshed,
			authorize: log.requests.filter((entry) => entry.path === "/authorize").map((entry) => entry.resource),
			exchange: log.requests
				.filter((entry) => entry.grantType === "authorization_code")
				.map((entry) => entry.resource),
			refresh: log.requests.filter((entry) => entry.grantType === "refresh_token").map((entry) => entry.resource),
		}).toEqual({
			signIn: "signed in",
			refreshed: "refreshed",
			authorize: [fixture.baseUrl],
			exchange: [fixture.baseUrl],
			refresh: [fixture.baseUrl],
		});
	});

	it("#given a grant stored with the slash spelling #then the refresh succeeds and rewrites it", async () => {
		const { fixture, harness, signIn, refresh } = await signedIn();
		await harness.store.update((current) => ({ ...current, resource: `${fixture.baseUrl}/` }));

		const refreshed = await refresh();

		expect({ signIn, refreshed, stored: harness.store.read()?.resource }).toEqual({
			signIn: "signed in",
			refreshed: "refreshed",
			stored: fixture.baseUrl,
		});
	});
});
