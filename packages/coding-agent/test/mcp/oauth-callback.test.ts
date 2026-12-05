import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer as createNetServer, Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopbackCallbackServer } from "../../src/core/extensions/builtin/mcp/auth/callback.ts";
import {
	type AuthCommandDeps,
	runAuth,
	runAuthComplete,
} from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import type { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import type { McpServerConfig } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { type IdpFixture, spawnOAuthIdp } from "./fixtures/spawn-idp.ts";

const openServers: LoopbackCallbackServer[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(openServers.splice(0).map((server) => server.close()));
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

function portOpen(port: number, host = "127.0.0.1"): Promise<boolean> {
	return new Promise((resolve) => {
		const socket: Socket = connect({ host, port }, () => {
			socket.destroy();
			resolve(true);
		});
		socket.on("error", () => resolve(false));
	});
}

async function freePort(): Promise<number> {
	const server = createNetServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

async function idp(args: string[] = []): Promise<IdpFixture> {
	const fixture = await spawnOAuthIdp(args);
	cleanups.push(fixture.cleanup);
	return fixture;
}

async function agentDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "mcp-callback-"));
	cleanups.push(() => rm(dir, { force: true, recursive: true }));
	return dir;
}

interface Harness {
	deps: AuthCommandDeps;
	browsered: URL[];
	store: McpTokenStore;
}

function makeHarness(dir: string, mcpUrl: string, overrides: Partial<McpServerConfig> = {}): Harness {
	const browsered: URL[] = [];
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
		...overrides,
	};
	const deps: AuthCommandDeps = {
		serverName: "fix",
		config,
		agentDir: dir,
		hasUI: true,
		notify: () => undefined,
		openBrowser: (url) => {
			browsered.push(url);
		},
		onReconnect: () => Promise.resolve(),
		pending: new Map<string, McpOAuthProvider>(),
	};
	return { deps, browsered, store: new McpTokenStore({ agentDir: dir, serverName: "fix", serverUrl: mcpUrl }) };
}

async function followAuthorize(url: URL): Promise<Response> {
	const response = await fetch(url, { redirect: "manual" });
	const location = response.headers.get("location");
	if (location === null) throw new Error(`authorize did not redirect: ${response.status}`);
	return fetch(location);
}

async function authorizeRedirectLocation(url: URL): Promise<string> {
	const response = await fetch(url, { redirect: "manual" });
	const location = response.headers.get("location");
	if (location === null) throw new Error(`authorize did not redirect: ${response.status}`);
	return location;
}

function activeServerHandleCount(): number {
	const getActiveHandles = Reflect.get(process, "_getActiveHandles");
	if (typeof getActiveHandles !== "function") throw new Error("process._getActiveHandles unavailable");
	const handles = Reflect.apply(getActiveHandles, process, []);
	if (!Array.isArray(handles)) throw new Error("process._getActiveHandles returned a non-array");
	return handles.filter((handle) => handle instanceof NetServer).length;
}

describe("LoopbackCallbackServer", () => {
	it("has no listener before the flow starts and binds only during it", async () => {
		const port = await freePort();
		expect(await portOpen(port)).toBe(false);
		const server = new LoopbackCallbackServer({ serverName: "s", port, validateState: () => true });
		openServers.push(server);
		const redirectUrl = await server.start();
		expect(redirectUrl).toBe(`http://127.0.0.1:${port}/callback`);
		expect(await portOpen(port)).toBe(true);
		await server.close();
		expect(await portOpen(port)).toBe(false);
	});

	it("completes when a valid code+state redirect arrives", async () => {
		const server = new LoopbackCallbackServer({ serverName: "s", validateState: (s) => s === "good" });
		openServers.push(server);
		const redirectUrl = await server.start();
		const waiter = server.waitForCode();
		await fetch(`${redirectUrl}?code=abc123&state=good`);
		const result = await waiter;
		expect(result).toEqual({ code: "abc123", state: "good" });
	});

	// D-21: an answer without the sign-in's state is discarded with a 400; the sign-in waits for its own answer.
	it.each([
		{ name: "a missing state", query: "code=abc" },
		{ name: "a wrong or replayed state", query: "code=abc&state=replayed" },
	])("answers $name with 400 and keeps waiting for the answer carrying the real state", async ({ query }) => {
		const port = await freePort();
		const server = new LoopbackCallbackServer({ serverName: "s", port, validateState: (state) => state === "good" });
		openServers.push(server);
		const redirectUrl = await server.start();
		const waiter = server.waitForCode();

		const stray = await fetch(`${redirectUrl}?${query}`);
		expect(stray.status).toBe(400);
		expect(await portOpen(port)).toBe(true);
		const answer = await fetch(`${redirectUrl}?code=real&state=good`);

		expect(answer.status).toBe(200);
		await expect(waiter).resolves.toMatchObject({ code: "real", state: "good" });
	});

	it("tears down the listener on timeout without leaking active server handles", async () => {
		const port = await freePort();
		const server = new LoopbackCallbackServer({ serverName: "s", port, timeoutMs: 60, validateState: () => true });
		openServers.push(server);
		const baselineHandles = activeServerHandleCount();
		await server.start();
		expect(activeServerHandleCount()).toBe(baselineHandles);
		expect(await portOpen(port)).toBe(true);
		await expect(server.waitForCode()).rejects.toMatchObject({ oauthKind: "needs_auth" });
		expect(await portOpen(port)).toBe(false);
		expect(activeServerHandleCount()).toBeLessThanOrEqual(baselineHandles);
	});

	it("fails fast with a clear message when a fixed port is already in use", async () => {
		const port = await freePort();
		const first = new LoopbackCallbackServer({ serverName: "s", port, validateState: () => true });
		openServers.push(first);
		await first.start();
		const second = new LoopbackCallbackServer({ serverName: "s", port, validateState: () => true });
		await expect(second.start()).rejects.toThrow(/already in use/);
	});

	it("rejects a second concurrent auth for the same server without opening another browser flow", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);

		const first = runAuth(harness.deps);
		await vi.waitFor(() => expect(harness.browsered).toHaveLength(1));

		await expect(runAuth(harness.deps)).rejects.toThrow(/already in progress/);
		expect(harness.browsered).toHaveLength(1);

		const authorizationUrl = harness.browsered[0];
		if (authorizationUrl === undefined) throw new Error("no authorization URL");
		const callback = await followAuthorize(authorizationUrl);
		expect(callback.status).toBe(200);
		await first;
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("runAuth uses the configured fixed callback port for a pre-registered client", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const port = await freePort();
		const harness = makeHarness(dir, fixture.mcpUrl, { oauth: { clientId: "static-client", callbackPort: port } });

		const auth = runAuth(harness.deps);
		await vi.waitFor(() => expect(harness.browsered).toHaveLength(1));

		const authorizationUrl = harness.browsered[0];
		if (authorizationUrl === undefined) throw new Error("no authorization URL");
		let completed = false;
		try {
			expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/callback`);
			expect(await portOpen(port)).toBe(true);
			const callback = await followAuthorize(authorizationUrl);
			expect(callback.status).toBe(200);
			await auth;
			completed = true;
		} finally {
			if (!completed) await followAuthorize(authorizationUrl).catch(() => undefined);
			await auth.catch(() => undefined);
		}
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("runAuth fails before opening a browser when the configured fixed callback port is busy", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const port = await freePort();
		const blocker = createNetServer();
		await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve));
		cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
		const harness = makeHarness(dir, fixture.mcpUrl, { oauth: { clientId: "static-client", callbackPort: port } });
		harness.deps.openBrowser = () => {
			throw new Error("browser should not open when the fixed callback port is busy");
		};

		await expect(runAuth(harness.deps)).rejects.toThrow(
			`port ${port} is already in use (another senpi auth flow may be running); free it or configure a different callback.`,
		);
		expect(harness.browsered).toHaveLength(0);
	});

	it("runAuth with a callback URL override opens no listener and completes through pasted redirect", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const port = await freePort();
		const harness = makeHarness(dir, fixture.mcpUrl);
		harness.deps.callbackUrl = `http://127.0.0.1:${port}/callback`;

		await runAuth(harness.deps);

		expect(await portOpen(port)).toBe(false);
		expect(harness.browsered).toHaveLength(1);
		expect(harness.deps.pending.has(harness.deps.serverName)).toBe(true);
		const authorizationUrl = harness.browsered[0];
		if (authorizationUrl === undefined) throw new Error("no authorization URL");
		const redirect = await authorizeRedirectLocation(authorizationUrl);
		await runAuthComplete(harness.deps, redirect);
		expect(await portOpen(port)).toBe(false);
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});
});

describe("loopback callback answers (D-21)", () => {
	function callbackFor(authorizationUrl: URL, params: Record<string, string>): string {
		const redirect = new URL(authorizationUrl.searchParams.get("redirect_uri") ?? "");
		for (const [key, value] of Object.entries(params)) redirect.searchParams.set(key, value);
		return redirect.href;
	}

	it("answers a callback with an unknown state 400 and keeps the sign-in waiting for its own answer", async () => {
		const fixture = await idp();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const auth = runAuth(harness.deps);
		const outcome = auth.then(
			() => "signed in",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await vi.waitFor(() => expect(harness.browsered).toHaveLength(1));
		const authorizationUrl = harness.browsered[0];
		if (authorizationUrl === undefined) throw new Error("no authorization URL");

		const stray = await fetch(callbackFor(authorizationUrl, { state: "not-this-flow", code: "forged" }));
		expect(stray.status).toBe(400);
		const callback = await followAuthorize(authorizationUrl);

		expect(callback.status).toBe(200);
		expect(await outcome).toBe("signed in");
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("reports the authorization server's error and description for a refused sign-in", async () => {
		const fixture = await idp();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const auth = runAuth(harness.deps);
		const failure = auth.then(
			() => undefined,
			(error: unknown) => error,
		);
		await vi.waitFor(() => expect(harness.browsered).toHaveLength(1));
		const authorizationUrl = harness.browsered[0];
		if (authorizationUrl === undefined) throw new Error("no authorization URL");
		const state = authorizationUrl.searchParams.get("state") ?? "";

		const denied = await fetch(
			callbackFor(authorizationUrl, { state, error: "access_denied", error_description: "Denied by user" }),
		);

		expect(denied.status).toBe(400);
		expect(await failure).toMatchObject({
			oauthKind: "authorization_denied",
			terminal: true,
			oauthError: "access_denied",
			oauthErrorDescription: "Denied by user",
		});
		expect(harness.store.read()?.accessToken).toBeUndefined();
	});

	it("refuses an error answer naming another issuer, when the server promises iss, as an issuer problem", async () => {
		const fixture = await idp(["--iss-supported"]);
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const failure = runAuth(harness.deps).then(
			() => undefined,
			(error: unknown) => error,
		);
		await vi.waitFor(() => expect(harness.browsered).toHaveLength(1));
		const authorizationUrl = harness.browsered[0];
		if (authorizationUrl === undefined) throw new Error("no authorization URL");
		const state = authorizationUrl.searchParams.get("state") ?? "";

		await fetch(
			callbackFor(authorizationUrl, {
				state,
				error: "access_denied",
				error_description: "Forged by a mix-up attacker",
				iss: "https://attacker.example",
			}),
		);

		const error = await failure;
		expect(error).toMatchObject({ name: "OAuthFlowError", oauthKind: "needs_auth" });
		expect(error).not.toHaveProperty("oauthErrorDescription", "Forged by a mix-up attacker");
		expect(String(error)).not.toContain("Forged by a mix-up attacker");
	});
});
