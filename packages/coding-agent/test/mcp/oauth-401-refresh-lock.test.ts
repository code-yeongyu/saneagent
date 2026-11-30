/**
 * D-17: a refresh that a 401 triggers runs under the token store's cross-process lock, like the preemptive one, and
 * is skipped when another holder of the sign-in already replaced the rejected token. Without that, two holders of one
 * sign-in (two sessions, or two connections in one session) both present the same rotating refresh token; the
 * authorization server sees reuse, revokes the whole token family and the user is signed out.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { respondToAuthChallenge } from "../../src/core/extensions/builtin/mcp/auth/challenge.ts";
import { beginAuthorization, completeAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { refreshManagerFor } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { createMcpLogger, fingerprintSecret } from "../../src/core/extensions/builtin/mcp/log.ts";
import {
	type McpHttpTransportSpec,
	materializeMcpTransport,
} from "../../src/core/extensions/builtin/mcp/transport-sdk.ts";
import { type IdpFixture, spawnOAuthIdp } from "./fixtures/spawn-idp.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const INITIALIZE = {
	jsonrpc: "2.0" as const,
	id: 1,
	method: "initialize",
	params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "d17", version: "1" } },
};

async function signedInWithRevokedAccessToken(): Promise<{ fixture: IdpFixture; agentDir: string }> {
	const fixture = await spawnOAuthIdp(["--rotate-refresh", "--no-expires-in"]);
	cleanups.push(fixture.cleanup);
	const agentDir = await mkdtemp(join(tmpdir(), "mcp-401-lock-"));
	cleanups.push(() => rm(agentDir, { force: true, recursive: true }));
	const provider = holderOfSignIn(agentDir, fixture.mcpUrl);
	const begin = await beginAuthorization(provider);
	if (begin.authorizationUrl === undefined) throw new Error("no authorization URL");
	const authorize = await fetch(begin.authorizationUrl, { redirect: "manual" });
	await completeAuthorization(provider, authorize.headers.get("location") ?? "");
	// The server revoked the access token early; tokens carry no expiry, so only the 401 shows it.
	await provider.store.update((record) =>
		record === undefined ? undefined : { ...record, accessToken: "AT_revoked_early" },
	);
	return { fixture, agentDir };
}

function holderOfSignIn(agentDir: string, mcpUrl: string): McpOAuthProvider {
	return new McpOAuthProvider({
		serverName: "fix",
		serverUrl: mcpUrl,
		store: new McpTokenStore({ agentDir, serverName: "fix", serverUrl: mcpUrl }),
		redirectUrl: "http://127.0.0.1:0/callback",
	});
}

// Holds every refresh-token request at the network edge until the second holder has reached the refresh too:
// either its own refresh request arrived (no lock) or it is waiting for the token store lock.
function holdRefreshesUntilBothHoldersRefresh(): { refreshRequests: () => number; outsideLock: () => number } {
	const realFetch = globalThis.fetch;
	const bothRefreshing = Promise.withResolvers<void>();
	let refreshRequests = 0;
	let lockEntries = 0;
	let locksHeld = 0;
	let outsideLock = 0;
	const check = (): void => {
		if (refreshRequests >= 2 || (refreshRequests >= 1 && lockEntries >= 2)) bothRefreshing.resolve();
	};
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(init?.body ?? "").includes("grant_type=refresh_token")) {
			refreshRequests++;
			if (locksHeld === 0) outsideLock++;
			check();
			await bothRefreshing.promise;
		}
		return realFetch(input, init);
	});
	const withLock = McpTokenStore.prototype.withLock;
	vi.spyOn(McpTokenStore.prototype, "withLock").mockImplementation(function (this: McpTokenStore, fn) {
		lockEntries++;
		check();
		return withLock.call(this, async () => {
			locksHeld++;
			try {
				return await fn();
			} finally {
				locksHeld--;
			}
		});
	});
	return { refreshRequests: () => refreshRequests, outsideLock: () => outsideLock };
}

function httpSpec(provider: McpOAuthProvider): McpHttpTransportSpec {
	return { kind: "http", url: new URL(provider.serverUrl), authProvider: provider, requestInit: undefined };
}

// The legacy (2025) era: the SDK's Streamable HTTP transport as senpi builds it. The modern era's 401 path is D-25's.
async function sendThroughLegacyTransport(provider: McpOAuthProvider): Promise<void> {
	const materialized = await materializeMcpTransport({
		spec: httpSpec(provider),
		logger: createMcpLogger("fix"),
		sink: { logger: { error: () => undefined } },
		elicitationUiProvider: undefined,
		onStart: () => undefined,
		serverName: "fix",
	});
	cleanups.push(() => materialized.close());
	await materialized.transport.start();
	await materialized.transport.send(INITIALIZE);
}

describe("refresh after a 401 (D-17)", () => {
	it("two holders of one sign-in meeting 401 together refresh once and both stay signed in", async () => {
		const { fixture, agentDir } = await signedInWithRevokedAccessToken();
		const first = holderOfSignIn(agentDir, fixture.mcpUrl);
		const second = holderOfSignIn(agentDir, fixture.mcpUrl);
		const edge = holdRefreshesUntilBothHoldersRefresh();

		const before = first.store.read();
		const results = await Promise.allSettled([sendThroughLegacyTransport(first), sendThroughLegacyTransport(second)]);

		expect(results).toEqual([
			{ status: "fulfilled", value: undefined },
			{ status: "fulfilled", value: undefined },
		]);
		expect(edge.refreshRequests()).toBe(1);
		// The SDK never refreshes on its own: the one refresh request is sent while the token-store lock is held.
		expect(edge.outsideLock()).toBe(0);
		expect((await fixture.getLog()).familyInvalidated).toBe(false);
		const record = first.store.read();
		expect(record?.refreshToken).toMatch(/^SENTINEL_RT_/);
		expect(record?.accessToken).toMatch(/^SENTINEL_AT_/);
		expect(record?.clientInfo).toEqual(before?.clientInfo);
		expect(second.tokens()?.access_token).toBe(record?.accessToken);
	});

	it("uses the token another holder stored after the refused request instead of refreshing again", async () => {
		const { fixture, agentDir } = await signedInWithRevokedAccessToken();
		const other = holderOfSignIn(agentDir, fixture.mcpUrl);
		await refreshManagerFor(other).refresh({ rejectedTokenFingerprint: fingerprintSecret("AT_revoked_early") });
		const replaced = other.store.read()?.accessToken;
		const refreshesBefore = (await fixture.getLog()).requests.filter(
			(entry) => entry.grantType === "refresh_token",
		).length;
		const holder = holderOfSignIn(agentDir, fixture.mcpUrl);

		const outcome = await respondToAuthChallenge({
			provider: holder,
			refresh: refreshManagerFor(holder),
			response: new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } }),
			replayable: true,
			operation: "tools/list",
			rejectedAccessToken: "AT_revoked_early",
		});

		expect(outcome).toBe("retry");
		expect(replaced).toMatch(/^SENTINEL_AT_/);
		expect(holder.tokens()?.access_token).toBe(replaced);
		const refreshesAfter = (await fixture.getLog()).requests.filter(
			(entry) => entry.grantType === "refresh_token",
		).length;
		expect(refreshesAfter).toBe(refreshesBefore);
	});
});
