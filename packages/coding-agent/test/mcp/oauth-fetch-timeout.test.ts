// D-20: every authorization-server request ends within 15 s, so an unresponsive server cannot hold the cross-process
// token-store lock: the refresh gives up with a retriable error and the next holder takes the lock at once.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpRefreshManager } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const serverUrl = "https://mcp.example.test/mcp";
const issuer = "https://as.example.test";
const discovered: OAuthServerInfo = {
	authorizationServerUrl: issuer,
	authorizationServerMetadata: {
		issuer,
		authorization_endpoint: `${issuer}/authorize`,
		token_endpoint: `${issuer}/token`,
		response_types_supported: ["code"],
		code_challenge_methods_supported: ["S256"],
	},
	resourceMetadata: { resource: serverUrl, authorization_servers: [issuer] },
};

function holder(agentDir: string): McpOAuthProvider {
	return new McpOAuthProvider({
		serverName: "fix",
		serverUrl,
		store: new McpTokenStore({ agentDir, serverName: "fix", serverUrl }),
		clientId: "static-client",
		redirectUrl: "http://127.0.0.1:8123/callback",
	});
}

describe("authorization-server request bound (D-20)", () => {
	it("a refresh against a server that never answers fails as transient after three bounded attempts and frees the lock", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "mcp-oauth-timeout-"));
		cleanups.push(() => rm(agentDir, { force: true, recursive: true }));
		const provider = holder(agentDir);
		await provider.store.write({
			accessToken: "AT_old",
			refreshToken: "RT_old",
			expiresAt: Date.now() + 1_000,
			resource: serverUrl,
			issuer,
		});
		const sent = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const requests: string[] = [];
		const manager = new McpRefreshManager(provider, {
			discover: () => Promise.resolve(discovered),
			fetchFn: (url, init) =>
				new Promise<Response>((_resolve, reject) => {
					sent[requests.length]?.resolve();
					requests.push(String(url));
					init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
				}),
		});

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const outcome = manager.refresh().then(
			() => undefined,
			(error: unknown) => error,
		);
		for (const request of sent) {
			await request.promise;
			// The request bound, then the in-lock retry delay before the next attempt.
			await vi.advanceTimersByTimeAsync(15_000 + 50);
		}
		const failure = await outcome;
		vi.useRealTimers();

		expect(requests).toEqual([`${issuer}/token`, `${issuer}/token`, `${issuer}/token`]);
		expect(failure).toMatchObject({ oauthKind: "transient", terminal: false, retriable: true });
		await expect(holder(agentDir).store.withLock(() => "lock is free")).resolves.toBe("lock is free");
		expect(provider.store.read()?.refreshToken).toBe("RT_old");
	});
});
