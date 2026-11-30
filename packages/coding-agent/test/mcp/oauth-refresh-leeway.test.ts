// D-18: a token is refreshed a tenth of its lifetime (at most a minute) before it expires, never right after it was
// issued, so short-lived tokens do not cost a discovery and a refresh-token rotation on every MCP call.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beginAuthorization, completeAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpRefreshManager } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { type IdpFixture, spawnOAuthIdp } from "./fixtures/spawn-idp.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function signedIn(expiresInSec: number): Promise<{ fixture: IdpFixture; manager: McpRefreshManager }> {
	const fixture = await spawnOAuthIdp(["--expire-access", String(expiresInSec)]);
	cleanups.push(fixture.cleanup);
	const agentDir = await mkdtemp(join(tmpdir(), "mcp-leeway-"));
	cleanups.push(() => rm(agentDir, { force: true, recursive: true }));
	const provider = new McpOAuthProvider({
		serverName: "fix",
		serverUrl: fixture.mcpUrl,
		store: new McpTokenStore({ agentDir, serverName: "fix", serverUrl: fixture.mcpUrl }),
		clientId: "static-client",
		redirectUrl: "http://127.0.0.1:8123/callback",
	});
	const begin = await beginAuthorization(provider);
	if (begin.authorizationUrl === undefined) throw new Error("no authorization URL");
	const authorize = await fetch(begin.authorizationUrl, { redirect: "manual" });
	await completeAuthorization(provider, authorize.headers.get("location") ?? "");
	return { fixture, manager: new McpRefreshManager(provider) };
}

async function refreshRequests(fixture: IdpFixture): Promise<number> {
	return (await fixture.getLog()).requests.filter((entry) => entry.grantType === "refresh_token").length;
}

describe("refresh leeway (D-18)", () => {
	it.each([
		{ lifetimeSec: 300, freshAtSec: [0, 200, 269], staleAtSec: 271 },
		{ lifetimeSec: 20, freshAtSec: [0, 10], staleAtSec: 19 },
	])(
		"a $lifetimeSec s token is used as is until $staleAtSec s, then refreshed once",
		async ({ lifetimeSec, freshAtSec, staleAtSec }) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const issuedAt = Date.now();
			const { fixture, manager } = await signedIn(lifetimeSec);

			for (const atSec of freshAtSec) {
				vi.setSystemTime(issuedAt + atSec * 1000);
				await manager.ensureFresh();
			}
			expect(await refreshRequests(fixture)).toBe(0);

			vi.setSystemTime(issuedAt + staleAtSec * 1000);
			await manager.ensureFresh();
			expect(await refreshRequests(fixture)).toBe(1);
		},
	);
});
