import { afterEach, describe, expect, it } from "vitest";
import { runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { beginAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { OAuthFlowError } from "../../src/core/extensions/builtin/mcp/auth/oauth-errors.ts";
import { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { agentDir, cleanups, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

// D-01 security contract (RFC 8707, RFC 9728 section 3.3, MCP spec 2026-07-28 Resource Parameter Implementation): the
// protected resource metadata's `resource` must name this MCP server (same origin, path prefix) before any token is
// requested for it; a mismatch writes nothing, registers no client and produces no authorization URL.

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

const AS = "https://as.example.com";

describe("the protected resource metadata's resource must name this MCP server (D-01)", () => {
	it("#given injected discovery naming another service #then beginAuthorization refuses with resource_mismatch and stores nothing", async () => {
		const store = new McpTokenStore({
			agentDir: await agentDir(),
			serverName: "res",
			serverUrl: "https://mcp.example.com/mcp",
		});
		const provider = new McpOAuthProvider({
			serverName: "res",
			serverUrl: "https://mcp.example.com/mcp",
			store,
			clientId: "static-client",
			redirectUrl: "http://127.0.0.1:8123/callback",
		});
		const discover = async () => ({
			authorizationServerUrl: AS,
			authorizationServerMetadata: {
				issuer: AS,
				authorization_endpoint: `${AS}/authorize`,
				token_endpoint: `${AS}/token`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			},
			resourceMetadata: { resource: "https://other.example/api", authorization_servers: [AS] },
		});

		const outcome = await beginAuthorization(provider, { discover }).then(
			() => "resolved",
			(error: unknown) => (error instanceof OAuthFlowError ? error.oauthKind : String(error)),
		);

		expect({ outcome, url: provider.lastAuthorizationUrl, stored: store.read() }).toEqual({
			outcome: "resource_mismatch",
			url: undefined,
			stored: undefined,
		});
	});

	it("#given a fixture whose metadata names another service #then /mcp auth-start fails before registering or authorizing", async () => {
		const fixture = await idp(["--prm-resource=https://other.example/api"]);
		const { deps } = makeHarness(await agentDir(), fixture.mcpUrl);

		await expect(runAuthStart(deps)).rejects.toMatchObject({ oauthKind: "resource_mismatch", terminal: true });

		const log = await fixture.getLog();
		expect({
			registers: log.registerHits,
			authorizes: log.requests.filter((entry) => entry.path === "/authorize"),
		}).toEqual({
			registers: 0,
			authorizes: [],
		});
	});

	it("#given metadata naming the server's origin #then /mcp auth-start proceeds with that resource", async () => {
		const fixture = await idp(["--prm-resource=origin"]);
		const { deps } = makeHarness(await agentDir(), fixture.mcpUrl);

		const url = new URL(await runAuthStart(deps));

		expect(url.searchParams.get("resource")).toBe(fixture.baseUrl);
	});
});
