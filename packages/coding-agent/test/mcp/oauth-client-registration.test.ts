import { afterEach, describe, expect, it } from "vitest";
import { runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { agentDir, cleanups, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function authorizationUrl(mcpUrl: string, overrides: Parameters<typeof makeHarness>[2] = {}): Promise<URL> {
	return new URL(await runAuthStart(makeHarness(await agentDir(), mcpUrl, overrides).deps));
}

function scopeOf(url: URL): string[] {
	return (url.searchParams.get("scope") ?? "").split(" ").filter((scope) => scope.length > 0);
}

const clientMetadataUrl = "https://client.example/doc.json";

// Client registration and authorization-request contract (MCP 2026-07-28 basic/authorization).
describe("mcp oauth client registration and authorization request", () => {
	it("(audit D-07) sends a client metadata URL only where the server advertises support, else registers", async () => {
		const supporting = await idp(["--cimd"]);
		const plain = await idp();

		const supported = await authorizationUrl(supporting.mcpUrl, { oauth: { clientMetadataUrl } });
		const unsupported = await authorizationUrl(plain.mcpUrl, { oauth: { clientMetadataUrl } });

		expect(supported.searchParams.get("client_id")).toBe(clientMetadataUrl);
		expect((await supporting.getLog()).registerHits).toBe(0);
		const registered = (await plain.getLog()).registrations.map((entry) => entry.clientId);
		expect(registered).toHaveLength(1);
		expect(unsupported.searchParams.get("client_id")).toBe(registered[0]);
	});

	it("(audit D-55) sends a configured oauth.clientName as client_name on dynamic registration", async () => {
		const fixture = await idp();
		await authorizationUrl(fixture.mcpUrl, { oauth: { clientName: "Claude Code" } });
		expect((await fixture.getLog()).registrations.map((entry) => entry.clientName)).toEqual(["Claude Code"]);
	});

	it("(audit D-07) clientRegistration cimd refuses a server without metadata-document support", async () => {
		const plain = await idp();
		// Variable, not a literal: `clientRegistration` is the setting this item adds to `oauth`.
		const oauth = { clientMetadataUrl, clientRegistration: "cimd" as const };
		await expect(authorizationUrl(plain.mcpUrl, { oauth })).rejects.toMatchObject({
			name: "OAuthFlowError",
			terminal: true,
		});
		expect((await plain.getLog()).registerHits).toBe(0);
	});

	it("(audit D-07) a configured clientId wins over a supported metadata document", async () => {
		const supporting = await idp(["--cimd"]);
		const url = await authorizationUrl(supporting.mcpUrl, { oauth: { clientId: "configured", clientMetadataUrl } });
		expect(url.searchParams.get("client_id")).toBe("configured");
		expect((await supporting.getLog()).registerHits).toBe(0);
	});

	it("(audit D-09) requests configured scopes even when the resource metadata lists others", async () => {
		const fixture = await idp(["--prm-scopes", "a"]);
		const url = await authorizationUrl(fixture.mcpUrl, { oauth: { scopes: ["b"] } });
		expect(scopeOf(url)).toContain("b");
	});

	it("(audit D-10) adds offline_access when the authorization server lists it", async () => {
		const fixture = await idp(["--as-scopes", "openid,offline_access", "--prm-scopes", "mcp"]);
		const url = await authorizationUrl(fixture.mcpUrl);
		expect(scopeOf(url)).toEqual(expect.arrayContaining(["mcp", "offline_access"]));
	});

	it("(audit D-13) builds the authorization URL from a configured authorization server metadata URL", async () => {
		const fixture = await idp(["--no-discovery"]);
		// Variable, not a literal: `authServerMetadataUrl` is the setting this item adds to `oauth`.
		const oauth = { flow: "code" as const, authServerMetadataUrl: `${fixture.baseUrl}/as-metadata` };
		const url = await authorizationUrl(fixture.mcpUrl, { oauth });
		expect(`${url.origin}${url.pathname}`).toBe(`${fixture.baseUrl}/authorize`);
	});
});
