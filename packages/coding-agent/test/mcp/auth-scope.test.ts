import { describe, expect, it } from "vitest";
import {
	type AuthorizationScopeInput,
	selectAuthorizationScope,
} from "../../src/core/extensions/builtin/mcp/auth/scope.ts";

// X-4 scope selection contract (MCP spec 2026-07-28 Scope Selection Strategy and Step-Up Authorization Flow), batch A
// rows: step-up union, challenge scope, protected resource scopes_supported, otherwise no scope parameter.

const cases: [string, AuthorizationScopeInput, string | undefined][] = [
	[
		"a pending step-up requests the union of granted, step-up, challenge and configured scopes, deduplicated",
		{
			stepUpScope: "write",
			grantedScope: "read write:limited",
			challengeScope: "write admin",
			configuredScopes: ["read", "profile"],
			scopesSupported: ["a"],
		},
		"read write:limited write admin profile",
	],
	[
		"the challenge scope comes before scopes_supported",
		{ challengeScope: "files:read", scopesSupported: ["a", "b"] },
		"files:read",
	],
	["scopes_supported without a challenge scope", { scopesSupported: ["a", "b"] }, "a b"],
	["nothing to request sends no scope", {}, undefined],
	["an empty step-up is no step-up", { stepUpScope: "", scopesSupported: ["a"] }, "a"],
	// Batch B rows (audit D-09, D-10).
	["configured scopes replace scopes_supported (D-09)", { configuredScopes: ["b"], scopesSupported: ["a"] }, "b"],
	[
		"configured scopes join the challenge scope (D-09)",
		{ challengeScope: "c", configuredScopes: ["b"], scopesSupported: ["a"] },
		"c b",
	],
	[
		"offline_access is appended when the authorization server lists it (D-10)",
		{ scopesSupported: ["mcp"], authorizationServerScopes: ["openid", "offline_access"], refreshTokenGrant: true },
		"mcp offline_access",
	],
	[
		"offline_access is not added when the authorization server does not list it (D-10)",
		{ scopesSupported: ["mcp"], authorizationServerScopes: ["mcp"], refreshTokenGrant: true },
		"mcp",
	],
	[
		"offline_access is never the only scope sent (D-10)",
		{ authorizationServerScopes: ["offline_access"], refreshTokenGrant: true },
		undefined,
	],
	[
		"offline_access needs the refresh_token grant (D-10)",
		{ scopesSupported: ["mcp"], authorizationServerScopes: ["offline_access"] },
		"mcp",
	],
];

describe("selectAuthorizationScope", () => {
	it.each(cases)("%s", (_case, input, expected) => {
		expect(selectAuthorizationScope(input)).toBe(expected);
	});
});
