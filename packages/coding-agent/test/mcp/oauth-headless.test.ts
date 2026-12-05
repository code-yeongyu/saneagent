import { afterEach, describe, expect, it } from "vitest";
import {
	runAuth,
	runAuthComplete,
	runAuthStart,
	runLogout,
} from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import type { McpToolCatalogEntry } from "../../src/core/extensions/builtin/mcp/catalog.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { buildMcpToolDefinitions } from "../../src/core/extensions/builtin/mcp/expose/register.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import { registerMcpServiceDirectTools } from "../../src/core/extensions/builtin/mcp/service-register.ts";
import type { McpConnectionEntry } from "../../src/core/extensions/builtin/mcp/service-types.ts";
import { connectAndRefreshMcpCatalog } from "../../src/core/extensions/builtin/mcp/startup-race.ts";
import { ToolSearchService } from "../../src/core/extensions/builtin/tool-search/service.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { capturingPi, registeredTool, testContext, textContent } from "./fixtures/register-call.ts";
import {
	agentDir,
	cleanups,
	followAuthorize,
	idp,
	makeHarness,
	poisonRefreshToken,
	writeMcpConfig,
} from "./fixtures/oauth-headless-harness.ts";
import { nearExpiry } from "./fixtures/oauth-expiry.ts";

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function redeemCodeDirectly(
	baseUrl: string,
	resource: string,
	redirect: string,
	verifier: string,
): Promise<void> {
	const url = new URL(redirect);
	const code = url.searchParams.get("code");
	if (code === null) throw new Error("expected authorization code");
	const response = await fetch(`${baseUrl}/token`, {
		body: new URLSearchParams({
			code,
			code_verifier: verifier,
			grant_type: "authorization_code",
			resource,
		}),
		method: "POST",
	});
	if (!response.ok) throw new Error(`direct redemption failed: ${response.status}`);
}

describe("headless oauth flows", () => {
	it("auth-start prints an authorize URL with S256 + resource; auth-complete stores tokens", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		const authUrl = await runAuthStart(harness.deps);
		const parsed = new URL(authUrl);
		expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
		expect(parsed.searchParams.get("resource")).toContain("/mcp");

		const redirect = await followAuthorize(authUrl);
		await runAuthComplete(harness.deps, redirect);
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
	});

	it("gives an actionable error for a malformed pasted redirect URL", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		await runAuthStart(harness.deps);
		await expect(runAuthComplete(harness.deps, "not-a-url")).rejects.toMatchObject({ name: "OAuthFlowError" });
	});

	it("gives retry guidance for a one-use authorization code without writing an access token", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		const authUrl = await runAuthStart(harness.deps);
		const redirect = await followAuthorize(authUrl);
		const codeVerifier = harness.store.read()?.codeVerifier;
		if (codeVerifier === undefined) throw new Error("expected stored PKCE verifier");
		await redeemCodeDirectly(fixture.baseUrl, fixture.mcpUrl, redirect, codeVerifier);

		await expect(runAuthComplete(harness.deps, redirect)).rejects.toThrow(/restart.*\/mcp auth-start fix/i);
		expect(harness.store.read()?.accessToken).toBeUndefined();
	});

	it("client_credentials grant stores a token without any listener", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl, {
			oauth: { flow: "client_credentials", clientId: "m2m-client" },
		});
		await runAuth(harness.deps);
		expect(harness.store.read()?.accessToken).toMatch(/^SENTINEL_AT_/);
		expect(harness.browsered).toHaveLength(0);
		expect(lastNote(harness.notes)?.message).toContain("client_credentials");
	});

	it("logout clears credentials so the next use needs auth again", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		const redirect = await followAuthorize(await runAuthStart(harness.deps));
		await runAuthComplete(harness.deps, redirect);
		expect(harness.store.read()?.accessToken).toBeDefined();
		await runLogout(harness.deps);
		expect(harness.store.read()).toBeUndefined();
	});

	it("fails fast in non-UI mode with a headless hint and no browser attempt", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl, { hasUI: false });
		await runAuth(harness.deps);
		const last = lastNote(harness.notes);
		expect(last?.type).toBe("error");
		expect(last?.message).toContain("/mcp auth-start");
		expect(harness.browsered).toHaveLength(0);
	});

	it("reports the headless auth-start flow when an auth-required tool is called without UI", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const config = makeHarness(dir, fixture.mcpUrl, { hasUI: false }).deps.config;
		const authPlan = resolveServerAuth({ agentDir: dir, config, serverName: "fix" });
		const connection = new ServerConnection({
			authProvider: authPlan.provider,
			config,
			logger: createMcpLogger("fix"),
			serverName: "fix",
		});
		cleanups.push(() => connection.dispose());
		const entry: McpToolCatalogEntry = {
			connection,
			requestTimeoutMs: config.requestTimeoutMs,
			schema: { type: "object" },
			server: "fix",
			tool: "secure_tool",
		};
		const [tool] = buildMcpToolDefinitions([entry]);
		if (tool === undefined) throw new Error("expected MCP tool definition");

		await expect(
			tool.execute("tc-auth", {}, undefined, undefined, testContext() as ExtensionToolContext),
		).rejects.toThrow(/\/mcp auth-start fix/);
	});

	it("reports the headless auth-start flow when degraded renew hits OAuth needs_auth", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const config = makeHarness(dir, fixture.mcpUrl, { hasUI: false }).deps.config;
		const authPlan = resolveServerAuth({ agentDir: dir, config, serverName: "fix" });
		const connection = new ServerConnection({
			authProvider: authPlan.provider,
			config,
			logger: createMcpLogger("fix"),
			serverName: "fix",
		});
		cleanups.push(() => connection.dispose());
		connection.markDegraded(new Error("stale test connection"));
		const entry: McpToolCatalogEntry = {
			connection,
			requestTimeoutMs: config.requestTimeoutMs,
			schema: { type: "object" },
			server: "fix",
			tool: "secure_tool",
		};
		const [tool] = buildMcpToolDefinitions([entry]);
		if (tool === undefined) throw new Error("expected MCP tool definition");

		await expect(
			tool.execute("tc-renew-auth", {}, undefined, undefined, testContext() as ExtensionToolContext),
		).rejects.toThrow(/\/mcp auth-start fix/);
	});

	it("refreshes near-expiry OAuth tokens through the real catalog and tool runtime path", async () => {
		const fixture = await idp(["--rotate-refresh"]);
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		const redirect = await followAuthorize(await runAuthStart(harness.deps));
		await runAuthComplete(harness.deps, redirect);
		await harness.store.update((current) => ({ ...current, ...nearExpiry() }));
		const authPlan = resolveServerAuth({ agentDir: dir, config: harness.deps.config, serverName: "fix" });
		const connection = new ServerConnection({
			authProvider: authPlan.provider,
			config: harness.deps.config,
			logger: createMcpLogger("fix"),
			serverName: "fix",
		});
		cleanups.push(() => connection.dispose());
		const entry: McpConnectionEntry = {
			agentDir: dir,
			authPlan,
			cacheRefreshedAfterConnect: false,
			configHash: "runtime-refresh",
			connection,
			counters: { callCount: 0, errorCount: 0, reconnectCount: 0, totalLatencyMs: 0 },
			createdAtMs: Date.now(),
			key: "fix\0runtime-refresh",
			logger: createMcpLogger("fix"),
			name: "fix",
		};
		const beforeCatalog = (await fixture.getLog()).tokenHits;

		await connectAndRefreshMcpCatalog(entry, harness.deps.config);

		const afterCatalog = (await fixture.getLog()).tokenHits;
		expect(afterCatalog - beforeCatalog).toBe(1);
		expect(entry.cachedCatalog?.tools.map((tool) => tool.name)).toContain("tool_1");
		const pi = capturingPi();
		await registerMcpServiceDirectTools(
			pi,
			{
				diagnostics: [],
				servers: {
					fix: {
						config: harness.deps.config,
						configHash: entry.configHash,
						name: "fix",
						source: "global",
						sourcePath: "<test>",
						state: "enabled",
						transport: "http",
					},
				},
				settings: { outputGuard: { maxBytes: 50 * 1024, maxLines: 2000 }, searchThreshold: 10, toolPrefix: "mcp" },
			},
			[entry],
			new ToolSearchService({
				getAllTools: () => [],
				getActiveTools: () => pi.getActiveTools(),
				setActiveTools: (names) => pi.setActiveTools([...names]),
			}),
		);
		await harness.store.update((current) => ({ ...current, ...nearExpiry() }));
		const tool = registeredTool(pi, "mcp_fix_tool_1");
		const beforeCalls = (await fixture.getLog()).tokenHits;

		const [first, second] = await Promise.all([
			tool.execute("tc-runtime-1", { value: "one" }, undefined, undefined, testContext() as ExtensionToolContext),
			tool.execute("tc-runtime-2", { value: "two" }, undefined, undefined, testContext() as ExtensionToolContext),
		]);

		const afterCalls = await fixture.getLog();
		expect(afterCalls.tokenHits - beforeCalls).toBe(1);
		expect(afterCalls.familyInvalidated).toBe(false);
		expect(textContent(first)).toBe("fixture tool_1 value=one mode=alpha");
		expect(textContent(second)).toBe("fixture tool_1 value=two mode=alpha");
	});

	it("marks needs_auth with auth-start guidance when catalog refresh sees revoked refresh credentials", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		const redirect = await followAuthorize(await runAuthStart(harness.deps));
		await runAuthComplete(harness.deps, redirect);
		await poisonRefreshToken(harness);
		const authPlan = resolveServerAuth({ agentDir: dir, config: harness.deps.config, serverName: "fix" });
		const connection = new ServerConnection({
			authProvider: authPlan.provider,
			config: harness.deps.config,
			logger: createMcpLogger("fix"),
			serverName: "fix",
		});
		cleanups.push(() => connection.dispose());
		const entry: McpConnectionEntry = {
			agentDir: dir,
			authPlan,
			cacheRefreshedAfterConnect: false,
			configHash: "runtime-invalid-refresh",
			connection,
			counters: { callCount: 0, errorCount: 0, reconnectCount: 0, totalLatencyMs: 0 },
			createdAtMs: Date.now(),
			key: "fix\0runtime-invalid-refresh",
			logger: createMcpLogger("fix"),
			name: "fix",
		};

		await expect(connectAndRefreshMcpCatalog(entry, harness.deps.config)).rejects.toThrow(/\/mcp auth-start fix/);

		expect(connection.state).toBe("needs_auth");
		expect(connection.lastError?.message).toMatch(/\/mcp auth-start fix/);
		expect(entry.cachedCatalog).toBeUndefined();
		// D-19: a refused refresh token spends the grant; the registered client stays for the next sign-in.
		expect(harness.store.read()?.refreshToken).toBeUndefined();
		expect(harness.store.read()?.accessToken).toBeUndefined();
		expect(harness.store.read()?.clientInfo?.client_id).toMatch(/^dcr-/);
	});

	it("keeps attachSession alive with needs_auth guidance when startup refresh sees revoked credentials", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		const redirect = await followAuthorize(await runAuthStart(harness.deps));
		await runAuthComplete(harness.deps, redirect);
		await poisonRefreshToken(harness);
		await writeMcpConfig(dir, harness.deps.config);
		const service = new McpService();
		cleanups.push(() => service.dispose("quit"));
		const pi = capturingPi();

		await service.attachSession(
			{ type: "session_start", reason: "startup" },
			{ cwd: dir, isProjectTrusted: () => true },
			pi,
			{ agentDir: dir },
		);
		await service.whenAttachSettled();
		expect(service.getConnection("fix")).toBeUndefined();
		expect((await service.refreshWireStatusSnapshot()).servers).toMatchObject([
			{ name: "fix", status: "needs_auth", authStatus: "notLoggedIn", serverInfo: null, tools: [] },
		]);

		expect(service.getServerSnapshots()).toMatchObject([
			{
				lastError: expect.stringMatching(/\/mcp auth-start fix/),
				lifecycleState: "needs_auth",
				name: "fix",
			},
		]);
		expect(pi.registeredTools).toEqual([]);
		// D-19: a refused refresh token spends the grant; the registered client stays for the next sign-in.
		expect(harness.store.read()?.refreshToken).toBeUndefined();
		expect(harness.store.read()?.accessToken).toBeUndefined();
		expect(harness.store.read()?.clientInfo?.client_id).toMatch(/^dcr-/);
	});

	it("surfaces auth-start guidance on manual reconnect when refresh credentials were rotated away", async () => {
		const fixture = await idp();
		const dir = await agentDir();
		const harness = makeHarness(dir, fixture.mcpUrl);
		const redirect = await followAuthorize(await runAuthStart(harness.deps));
		await runAuthComplete(harness.deps, redirect);
		await writeMcpConfig(dir, harness.deps.config);
		const service = new McpService();
		cleanups.push(() => service.dispose("quit"));
		await service.attachSession(
			{ type: "session_start", reason: "startup" },
			{ cwd: dir, isProjectTrusted: () => true },
			capturingPi(),
			{ agentDir: dir },
		);
		await service.whenAttachSettled();
		expect(service.getConnection("fix")?.state).toBe("connected");
		await poisonRefreshToken(harness);

		await expect(service.reconnectServer("fix")).rejects.toThrow(/\/mcp auth-start fix/);
		expect(service.getConnection("fix")).toBeUndefined();
		expect((await service.refreshWireStatusSnapshot()).servers).toMatchObject([
			{ name: "fix", status: "needs_auth", authStatus: "notLoggedIn", serverInfo: null, tools: [] },
		]);

		expect(service.getServerSnapshots()).toMatchObject([
			{
				lastError: expect.stringMatching(/\/mcp auth-start fix/),
				lifecycleState: "needs_auth",
				name: "fix",
			},
		]);
		// D-19: a refused refresh token spends the grant; the registered client stays for the next sign-in.
		expect(harness.store.read()?.refreshToken).toBeUndefined();
		expect(harness.store.read()?.accessToken).toBeUndefined();
		expect(harness.store.read()?.clientInfo?.client_id).toMatch(/^dcr-/);
	});
});

function lastNote(notes: readonly { message: string; type: string }[]): { message: string; type: string } | undefined {
	return notes[notes.length - 1];
}
