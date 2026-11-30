import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAuth, runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { loadMcpConfig } from "../../src/core/extensions/builtin/mcp/config.ts";
import { makeRoot, writeJson } from "./config-test-helpers.ts";
import { agentDir, cleanups, followAuthorize, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function authorizationUrl(mcpUrl: string, overrides: Parameters<typeof makeHarness>[2] = {}): Promise<URL> {
	return new URL(await runAuthStart(makeHarness(await agentDir(), mcpUrl, overrides).deps));
}

function scopeOf(url: URL): string[] {
	return (url.searchParams.get("scope") ?? "").split(" ").filter((scope) => scope.length > 0);
}

// Client registration and authorization-request contract (MCP 2026-07-28 basic/authorization).
describe("mcp oauth client registration and authorization request", () => {
	it("(audit D-07) sends a client metadata URL only where the server advertises support, else registers", async () => {
		const clientMetadataUrl = "https://client.example/senpi-client.json";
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

	it("(audit D-08) authenticates a configured client secret with client_secret_basic in both grants", async () => {
		const fixture = await idp(["--client-secret", "cc-client:s3cret"]);
		const root = makeRoot();
		const env = { CC_SECRET: "s3cret" };
		const oauth = { clientId: "cc-client", clientSecret: { $env: "CC_SECRET" } };
		writeJson(join(root.agentDir, "mcp.json"), {
			mcpServers: {
				m2m: { type: "http", url: fixture.mcpUrl, oauth: { ...oauth, flow: "client_credentials" } },
				code: { type: "http", url: fixture.mcpUrl, oauth: { ...oauth, flow: "code" } },
			},
		});
		const loaded = loadMcpConfig({ agentDir: root.agentDir, cwd: root.cwd, env, projectTrusted: true });

		const m2m = makeHarness(await agentDir(), fixture.mcpUrl, { oauth: loaded.servers.m2m?.config?.oauth });
		await runAuth({ ...m2m.deps, env });
		expect(m2m.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);

		const code = makeHarness(await agentDir(), fixture.mcpUrl, { oauth: loaded.servers.code?.config?.oauth });
		const deps = { ...code.deps, env };
		await runAuthComplete(deps, await followAuthorize(await runAuthStart(deps)));
		expect(code.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);

		const grants = (await fixture.getLog()).requests.filter((entry) => entry.path === "/token");
		expect(grants.map((entry) => [entry.grantType, entry.note])).toEqual([
			["client_credentials", "client_secret_basic"],
			["authorization_code", "client_secret_basic"],
		]);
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

	it("(audit D-12) auth-start redirects to a real loopback listener when no callbackPort is set", async () => {
		const fixture = await idp();
		const redirect = new URL((await authorizationUrl(fixture.mcpUrl)).searchParams.get("redirect_uri") ?? "");
		expect(redirect.hostname).toBe("127.0.0.1");
		expect(Number(redirect.port)).toBeGreaterThan(0);
		const answer = await fetch(redirect, { signal: AbortSignal.timeout(2000) });
		expect(answer.status).toBeGreaterThanOrEqual(200);
	});

	it("(audit D-13) builds the authorization URL from a configured authorization server metadata URL", async () => {
		const fixture = await idp(["--no-discovery"]);
		// Variable, not a literal: `authServerMetadataUrl` is the setting this item adds to `oauth`.
		const oauth = { flow: "code" as const, authServerMetadataUrl: `${fixture.baseUrl}/as-metadata` };
		const url = await authorizationUrl(fixture.mcpUrl, { oauth });
		expect(`${url.origin}${url.pathname}`).toBe(`${fixture.baseUrl}/authorize`);
	});
});
