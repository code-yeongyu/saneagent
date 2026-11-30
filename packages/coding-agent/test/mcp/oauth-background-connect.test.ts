import { afterEach, describe, expect, it } from "vitest";
import { runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import type { McpServerConfig } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { agentDir, cleanups, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";
import type { IdpFixture } from "./fixtures/spawn-idp.ts";

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

// Requests a background connect must never send: it may only refresh an existing grant (MCP 2026-07-28 security
// considerations: a client registers only redirect URIs it will use, never the old port-0 placeholder).
async function signInRequests(fixture: IdpFixture): Promise<{ register: number; authorize: number; token: number }> {
	const log = await fixture.getLog();
	const count = (path: string) => log.requests.filter((entry) => entry.path === path).length;
	return { register: log.registerHits, authorize: count("/authorize"), token: log.tokenHits };
}

async function backgroundConnect(dir: string, config: McpServerConfig) {
	const plan = resolveServerAuth({ agentDir: dir, config, serverName: "fix" });
	const connection = new ServerConnection({
		serverName: "fix",
		config,
		logger: createMcpLogger("fix"),
		authProvider: plan.provider,
	});
	cleanups.push(() => connection.dispose());
	await connection.connect().catch(() => undefined);
	return { connection, provider: plan.provider };
}

describe("mcp background connect to a token-less OAuth server (audit D-11, D-14)", () => {
	it("ends in needs_auth without registering, authorizing or requesting a token", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);

		const { connection, provider } = await backgroundConnect(dir, harness.deps.config);

		expect(connection.state).toBe("needs_auth");
		expect(await signInRequests(fixture)).toEqual({ register: 0, authorize: 0, token: 0 });
		expect(provider?.lastChallenge()?.resourceMetadataUrl).toBe(
			`${fixture.baseUrl}/.well-known/oauth-protected-resource`,
		);

		const url = new URL(await runAuthStart(harness.deps));
		const registrations = (await fixture.getLog()).registrations;
		expect(registrations).toHaveLength(1);
		expect(Number(new URL(registrations[0]?.redirectUris[0] ?? "").port)).toBeGreaterThan(0);
		expect(url.searchParams.get("client_id")).toBe(registrations[0]?.clientId);
	});

	it("keeps OAuth for a server whose only header is not a credential (D-14)", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const config = makeHarness(dir, fixture.mcpUrl, { headers: { "X-Tenant": "a" } }).deps.config;

		const { connection } = await backgroundConnect(dir, config);

		expect(connection.state).toBe("needs_auth");
		expect(await signInRequests(fixture)).toEqual({ register: 0, authorize: 0, token: 0 });
	});
});
