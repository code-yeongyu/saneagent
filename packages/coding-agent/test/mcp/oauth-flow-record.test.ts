// D-22 (RFC 9207, spec 2026-07-28 Authorization Response Validation): the issuer a sign-in expects, and the token
// endpoint its code is redeemed at, are recorded with its PKCE verifier before the redirect. Another session that
// re-discovers in between changes neither.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type AuthCommandDeps,
	runAuthComplete,
	runAuthStart,
} from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import type { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import type { McpServerConfig } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { type IdpFixture, spawnOAuthIdp } from "./fixtures/spawn-idp.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function idp(args: string[] = []): Promise<IdpFixture> {
	const fixture = await spawnOAuthIdp(args);
	cleanups.push(fixture.cleanup);
	return fixture;
}

function deps(agentDir: string, mcpUrl: string): AuthCommandDeps {
	const config: McpServerConfig = {
		type: "http",
		url: mcpUrl,
		args: [],
		enabled: true,
		lifecycle: "lazy",
		connectTimeoutMs: 4000,
		requestTimeoutMs: 4000,
		startupTimeoutMs: 250,
		idleTimeoutMin: 10,
		exposure: "auto",
		logLevel: "info",
		oauth: { clientId: "static-client" },
	};
	return {
		serverName: "fix",
		config,
		agentDir,
		hasUI: true,
		notify: () => undefined,
		onReconnect: () => Promise.resolve(),
		pending: new Map<string, McpOAuthProvider>(),
	};
}

async function tokenRequests(fixture: IdpFixture): Promise<number> {
	return (await fixture.getLog()).tokenHits;
}

// A sign-in started against `original`, then another session records `other` as the server's authorization server.
async function signInInterruptedByRediscovery(): Promise<{
	original: IdpFixture;
	other: IdpFixture;
	harness: AuthCommandDeps;
	store: McpTokenStore;
	redirect: URL;
}> {
	const original = await idp(["--iss", "match"]);
	const other = await idp();
	const agentDir = await mkdtemp(join(tmpdir(), "mcp-flow-record-"));
	cleanups.push(() => rm(agentDir, { force: true, recursive: true }));
	const harness = deps(agentDir, original.mcpUrl);
	const authorize = await fetch(await runAuthStart(harness), { redirect: "manual" });
	const redirect = new URL(authorize.headers.get("location") ?? "");
	const otherMetadata = await (await fetch(`${other.baseUrl}/.well-known/oauth-authorization-server`)).json();
	const rediscovering = resolveServerAuth({ agentDir, config: harness.config, serverName: "fix" }).provider;
	if (rediscovering === undefined) throw new Error("no provider");
	await rediscovering.saveDiscoveryState({
		authorizationServerUrl: other.baseUrl,
		authorizationServerMetadata: otherMetadata,
		resourceMetadata: { resource: original.mcpUrl, authorization_servers: [other.baseUrl] },
	});
	const store = new McpTokenStore({ agentDir, serverName: "fix", serverUrl: original.mcpUrl });
	return { original, other, harness, store, redirect };
}

describe("authorization flow record (D-22)", () => {
	it("redeems the code at the authorization server the sign-in redirected to", async () => {
		const { original, other, harness, store, redirect } = await signInInterruptedByRediscovery();
		const before = await tokenRequests(original);

		await runAuthComplete(harness, redirect.href);

		expect(await tokenRequests(other)).toBe(0);
		expect((await tokenRequests(original)) - before).toBe(1);
		expect(store.read()).toMatchObject({
			accessToken: expect.stringMatching(/^SENTINEL_AT_/),
			issuer: original.baseUrl,
		});
	});

	it("refuses an answer naming the re-discovered issuer and sends the code nowhere", async () => {
		const { original, other, harness, store, redirect } = await signInInterruptedByRediscovery();
		const before = await tokenRequests(original);
		redirect.searchParams.set("iss", other.baseUrl);

		await expect(runAuthComplete(harness, redirect.href)).rejects.toMatchObject({
			name: "OAuthFlowError",
			oauthKind: "needs_auth",
		});

		expect(await tokenRequests(other)).toBe(0);
		expect(await tokenRequests(original)).toBe(before);
		expect(store.read()?.accessToken).toBeUndefined();
	});
});
