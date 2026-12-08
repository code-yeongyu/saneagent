import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer as createNetServer, Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

interface TrackedAuthFlow {
	abort: () => void;
	settle: () => Promise<void>;
}

const activeFlows: TrackedAuthFlow[] = [];
const idpCleanups: (() => Promise<void>)[] = [];
const openServers: LoopbackCallbackServer[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	// Tear down any unsettled runAuth flows before removing temp dirs so no 5-minute loopback listener leaks across tests.
	for (const flow of activeFlows) flow.abort();
	await Promise.all(idpCleanups.splice(0).map((fn) => fn()));
	await Promise.all(activeFlows.splice(0).map((flow) => flow.settle()));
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
	idpCleanups.push(fixture.cleanup);
	return fixture;
}

async function agentDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "mcp-callback-"));
	cleanups.push(() => rm(dir, { force: true, recursive: true }));
	return dir;
}

function abortLoopbackCallback(url: URL): Promise<void> {
	const redirectUri = url.searchParams.get("redirect_uri");
	const state = url.searchParams.get("state");
	if (redirectUri === null || state === null) return Promise.resolve();
	const abortUrl = new URL(redirectUri);
	abortUrl.searchParams.set("state", state);
	abortUrl.searchParams.set("error", "access_denied");
	abortUrl.searchParams.set("error_description", "test cleanup");
	return fetch(abortUrl).then(
		() => undefined,
		() => undefined,
	);
}

interface Harness {
	deps: AuthCommandDeps;
	browsered: URL[];
	onBrowser: (listener: (url: URL) => void) => () => void;
	beginTeardown: () => void;
	store: McpTokenStore;
}

function makeHarness(dir: string, mcpUrl: string, overrides: Partial<McpServerConfig> = {}): Harness {
	const browsered: URL[] = [];
	const activeAuth = new Set<string>();
	const browserListeners = new Set<(url: URL) => void>();
	let tearingDown = false;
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
			for (const listener of [...browserListeners]) listener(url);
			if (tearingDown) void abortLoopbackCallback(url);
		},
		onReconnect: () => Promise.resolve(),
		pending: new Map<string, McpOAuthProvider>(),
		// Per-harness guard isolates each test's in-progress lock from the module-level fallback (senpi#8171).
		interactiveGuard: {
			begin: (name) => {
				if (activeAuth.has(name)) return false;
				activeAuth.add(name);
				return true;
			},
			end: (name) => {
				activeAuth.delete(name);
			},
		},
	};
	return {
		deps,
		browsered,
		onBrowser: (listener) => {
			browserListeners.add(listener);
			return () => {
				browserListeners.delete(listener);
			};
		},
		beginTeardown: () => {
			tearingDown = true;
			for (const url of browsered) void abortLoopbackCallback(url);
		},
		store: new McpTokenStore({ agentDir: dir, serverName: "fix", serverUrl: mcpUrl }),
	};
}

interface StartedAuth {
	auth: Promise<void>;
	browserOpened: Promise<URL>;
}

function startAuth(harness: Harness): StartedAuth {
	let resolveBrowser!: (url: URL) => void;
	const rawBrowserOpened = new Promise<URL>((resolve) => {
		resolveBrowser = resolve;
	});
	const unsubscribe = harness.onBrowser((url) => {
		unsubscribe();
		resolveBrowser(url);
	});
	const auth = runAuth(harness.deps);
	let settled = false;
	const settledPromise = auth.then(
		() => {
			settled = true;
			unsubscribe();
		},
		() => {
			settled = true;
			unsubscribe();
		},
	);
	activeFlows.push({
		abort: () => {
			if (!settled) harness.beginTeardown();
		},
		settle: () => settledPromise,
	});
	const settledBeforeBrowser = auth.then(
		() => {
			throw new Error("runAuth resolved without opening a browser");
		},
		(error: unknown) => {
			throw error;
		},
	);
	settledBeforeBrowser.catch(() => undefined);
	const browserOpened = Promise.race([rawBrowserOpened, settledBeforeBrowser]);
	browserOpened.catch(() => undefined);
	return { auth, browserOpened };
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

		const first = startAuth(harness);
		const authorizationUrl = await first.browserOpened;

		await expect(runAuth(harness.deps)).rejects.toThrow(/already in progress/);
		expect(harness.browsered).toHaveLength(1);

		const callback = await followAuthorize(authorizationUrl);
		expect(callback.status).toBe(200);
		await first.auth;
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("isolates interactive auth per harness, surfaces early rejections, and tears down abandoned flows (senpi#8171)", async () => {
		const fixture = await idp();
		const firstHarness = makeHarness(await agentDir(), fixture.mcpUrl);
		const secondHarness = makeHarness(await agentDir(), fixture.mcpUrl);

		// First flow stays parked on its loopback listener, holding "fix" in its own guard.
		const first = startAuth(firstHarness);
		const firstUrl = await first.browserOpened;
		const firstPort = Number(new URL(firstUrl.searchParams.get("redirect_uri") ?? "").port);
		expect(await portOpen(firstPort)).toBe(true);

		// An early rejection on a second flow for the same harness surfaces directly from browserOpened (never masked).
		const duplicate = startAuth(firstHarness);
		await expect(duplicate.browserOpened).rejects.toThrow(/already in progress/);
		await expect(duplicate.auth).rejects.toThrow(/already in progress/);

		// A separate harness for the same server name is isolated and completes cleanly while the first is still open.
		const second = startAuth(secondHarness);
		const secondUrl = await second.browserOpened;
		expect((await followAuthorize(secondUrl)).status).toBe(200);
		await second.auth;
		expect(secondHarness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);

		// Aborting the abandoned flow closes its loopback listener and settles runAuth instead of leaving a 5-minute leak.
		firstHarness.beginTeardown();
		await expect(first.auth).rejects.toMatchObject({ oauthKind: "authorization_denied" });
		expect(await portOpen(firstPort)).toBe(false);
	});

	it("runAuth uses the configured fixed callback port for a pre-registered client", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const port = await freePort();
		const harness = makeHarness(dir, fixture.mcpUrl, { oauth: { clientId: "static-client", callbackPort: port } });

		const { auth, browserOpened } = startAuth(harness);
		const authorizationUrl = await browserOpened;

		expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/callback`);
		expect(await portOpen(port)).toBe(true);
		const callback = await followAuthorize(authorizationUrl);
		expect(callback.status).toBe(200);
		await auth;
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
		const { auth, browserOpened } = startAuth(harness);
		const authorizationUrl = await browserOpened;

		const stray = await fetch(callbackFor(authorizationUrl, { state: "not-this-flow", code: "forged" }));
		expect(stray.status).toBe(400);
		const callback = await followAuthorize(authorizationUrl);

		expect(callback.status).toBe(200);
		await auth;
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("reports the authorization server's error and description for a refused sign-in", async () => {
		const fixture = await idp();
		const harness = makeHarness(await agentDir(), fixture.mcpUrl);
		const { auth, browserOpened } = startAuth(harness);
		const authorizationUrl = await browserOpened;
		const state = authorizationUrl.searchParams.get("state") ?? "";
		const failure = auth.then(
			() => undefined,
			(error: unknown) => error,
		);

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
		const { auth, browserOpened } = startAuth(harness);
		const authorizationUrl = await browserOpened;
		const state = authorizationUrl.searchParams.get("state") ?? "";
		const failure = auth.then(
			() => undefined,
			(error: unknown) => error,
		);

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
