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
		["the challenge scope", ["--challenge-scope=files:read", "--prm-scopes=a,b"], "files:read"],
		["scopes_supported without a challenge scope", ["--prm-scopes=a,b"], "a b"],
		["no scope parameter with neither", [], null],
	])("#then the authorization URL carries %s", async (_case, flags, expected) => {
		const fixture = await idp(flags);
		const { deps } = makeHarness(await agentDir(), fixture.mcpUrl);

		const url = new URL(await runAuthStart(deps));

		expect(url.searchParams.get("scope")).toBe(expected);
	});
});
