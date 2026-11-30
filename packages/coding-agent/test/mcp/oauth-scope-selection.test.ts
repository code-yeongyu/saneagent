import { afterEach, describe, expect, it } from "vitest";
import { runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { agentDir, cleanups, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

// D-05 protocol contract (MCP spec 2026-07-28 Scope Selection Strategy): `/mcp auth-start` requests the scope of the
// server's 401 challenge first, else the protected resource metadata's scopes_supported, else no scope parameter.
// The selection table itself is owned by auth-scope.test.ts; this file proves the command uses it.

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

describe("/mcp auth-start requests the challenge's scope first (D-05)", () => {
	it.each([
		// `--as-scopes=mcp`: the authorization server offers no offline_access, so only D-05's order is under test.
		["the challenge scope", ["--challenge-scope=files:read", "--prm-scopes=a,b", "--as-scopes=mcp"], "files:read"],
		["scopes_supported without a challenge scope", ["--prm-scopes=a,b", "--as-scopes=mcp"], "a b"],
		["no scope parameter with neither", [], null],
	])("#then the authorization URL carries %s", async (_case, flags, expected) => {
		const fixture = await idp(flags);
		const { deps } = makeHarness(await agentDir(), fixture.mcpUrl);

		const url = new URL(await runAuthStart(deps));

		expect(url.searchParams.get("scope")).toBe(expected);
	});
});

// D-09, D-10 (batch B rows of the same table): configured scopes are always requested, and offline_access is added
// where the authorization server offers it (MCP spec 2026-07-28 Refresh Tokens, MAY).
describe("/mcp auth-start requests configured scopes and offline_access (D-09, D-10)", () => {
	it.each([
		["configured scopes instead of scopes_supported", ["--prm-scopes=a", "--as-scopes=mcp"], ["b"], "b"],
		[
			"configured scopes joined with the challenge scope",
			["--challenge-scope=c", "--prm-scopes=a", "--as-scopes=mcp"],
			["b"],
			"c b",
		],
		[
			"offline_access where the authorization server lists it",
			["--prm-scopes=mcp", "--as-scopes=openid,offline_access"],
			undefined,
			"mcp offline_access",
		],
		["no offline_access where it is not listed", ["--prm-scopes=mcp", "--as-scopes=openid"], undefined, "mcp"],
		[
			"no scope and no offline_access with nothing to request",
			["--as-scopes=openid,offline_access"],
			undefined,
			null,
		],
	])("#then the authorization URL carries %s", async (_case, flags, scopes, expected) => {
		const fixture = await idp(flags);
		const { deps } = makeHarness(await agentDir(), fixture.mcpUrl, scopes === undefined ? {} : { oauth: { scopes } });

		const url = new URL(await runAuthStart(deps));

		expect(url.searchParams.get("scope")).toBe(expected);
		expect(url.searchParams.get("prompt")).toBe(expected?.includes("offline_access") ? "consent" : null);
	});
});
