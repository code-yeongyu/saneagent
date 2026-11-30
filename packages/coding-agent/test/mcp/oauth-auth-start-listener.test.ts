import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import { agentDir, cleanups, followAuthorize, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

function redirectOf(authorizationUrl: string): URL {
	return new URL(new URL(authorizationUrl).searchParams.get("redirect_uri") ?? "");
}

function wrongState(redirect: URL): URL {
	const probe = new URL(redirect);
	probe.searchParams.set("code", "x");
	probe.searchParams.set("state", "not-the-flow-state");
	return probe;
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

// `/mcp auth-start` redirect URI contract: a registered loopback redirect (RFC 8252 7.3), never port 0.
describe("mcp auth-start loopback listener (audit D-12)", () => {
	it("redirects to a listening loopback port when no callbackPort is set", async () => {
		const fixture = await idp();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const redirect = redirectOf(await runAuthStart(harness.deps));
		expect(Number(redirect.port)).toBeGreaterThan(0);
		const answer = await fetch(wrongState(redirect), { signal: AbortSignal.timeout(2000) });
		expect(answer.status).toBe(400);
	});

	it("completes through the browser callback on the listener", async () => {
		const fixture = await idp();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const reconnected = Promise.withResolvers<void>();
		const deps = { ...harness.deps, onReconnect: async () => reconnected.resolve() };
		const location = await followAuthorize(await runAuthStart(deps));
		expect((await fetch(location, { signal: AbortSignal.timeout(2000) })).status).toBe(200);
		await reconnected.promise;
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("completes through auth-complete and closes the listener", async () => {
		const fixture = await idp();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const authorizationUrl = await runAuthStart(harness.deps);
		await runAuthComplete(harness.deps, await followAuthorize(authorizationUrl));
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
		await expect(fetch(redirectOf(authorizationUrl), { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
	});

	it("uses a configured loopback callbackUrl with its host and path", async () => {
		const fixture = await idp();
		const callbackUrl = `http://localhost:${await freePort()}/oauth/cb`;
		// Variable, not a literal: `callbackUrl` is the setting this item adds to `oauth`.
		const oauth = { flow: "code" as const, callbackUrl };
		const harness = makeHarness(await agentDir(), fixture.mcpUrl, { oauth });
		const redirect = redirectOf(await runAuthStart(harness.deps));
		expect(redirect.href).toBe(callbackUrl);
		const answer = await fetch(wrongState(redirect), { signal: AbortSignal.timeout(2000) });
		expect(answer.status).toBe(400);
	});

	it("refuses a callbackUrl that is not a loopback http URI before contacting the server", async () => {
		const fixture = await idp();
		const oauth = { flow: "code" as const, callbackUrl: "https://example.com/cb" };
		const harness = makeHarness(await agentDir(), fixture.mcpUrl, { oauth });
		await expect(runAuthStart(harness.deps)).rejects.toMatchObject({ name: "OAuthFlowError", terminal: true });
		expect((await fixture.getLog()).registerHits).toBe(0);
	});

	it("closes a pending listener when the service that holds the sign-in is disposed", async () => {
		const fixture = await idp();
		const service = new McpService();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const redirect = redirectOf(await runAuthStart({ ...harness.deps, pending: service.getPendingAuth() }));
		await service.dispose("quit");
		expect(service.getPendingAuth().size).toBe(0);
		await expect(fetch(redirect, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
	});

	it("closes the earlier listener when a second auth-start replaces it", async () => {
		const fixture = await idp();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const first = redirectOf(await runAuthStart(harness.deps));
		const second = redirectOf(await runAuthStart(harness.deps));
		expect(second.port).not.toBe(first.port);
		await expect(fetch(first, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
	});
});
