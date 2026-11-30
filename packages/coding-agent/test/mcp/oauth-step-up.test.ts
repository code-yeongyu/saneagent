import { afterEach, describe, expect, it } from "vitest";
import { runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { resolveServerAuth } from "../../src/core/extensions/builtin/mcp/auth/context.ts";
import { OAuthFlowError } from "../../src/core/extensions/builtin/mcp/auth/oauth-errors.ts";
import type { McpToolCatalogEntry } from "../../src/core/extensions/builtin/mcp/catalog.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { buildMcpToolDefinitions } from "../../src/core/extensions/builtin/mcp/expose/register.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import { modernHttpFetch } from "../../src/core/extensions/builtin/mcp/modern/http-fetch.ts";
import { isMcpNeedsAuthError } from "../../src/core/extensions/builtin/mcp/needs-auth.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { testContext } from "./fixtures/register-call.ts";
import {
	agentDir,
	cleanups,
	followAuthorize,
	type Harness,
	idp,
	makeHarness,
} from "./fixtures/oauth-headless-harness.ts";
import { MCP_URL, protectedResource } from "./fixtures/oauth-protected-resource.ts";

// D-06 protocol contract (MCP spec 2026-07-28 Step-Up Authorization Flow): a 403 insufficient_scope is not answered by
// refreshing the same grant. The connection reports needs_auth, the challenged scope is stored, and the next sign-in
// requests the union of the granted and challenged scopes; once granted, the stored step-up scope is cleared.

const realFetch = globalThis.fetch;
afterEach(async () => {
	globalThis.fetch = realFetch;
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

function causeKinds(error: unknown): string[] {
	const kinds: string[] = [];
	for (let current = error; current instanceof Error; current = current.cause) {
		if (current instanceof OAuthFlowError) kinds.push(current.oauthKind);
	}
	return kinds;
}

async function signIn(deps: Harness["deps"]): Promise<URL> {
	const url = new URL(await runAuthStart(deps));
	await runAuthComplete(deps, await followAuthorize(url.toString()));
	return url;
}

function toolOn(deps: Harness["deps"]) {
	const config = deps.config;
	const plan = resolveServerAuth({ agentDir: deps.agentDir, config, serverName: "fix" });
	const connection = new ServerConnection({
		authProvider: plan.provider,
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
		tool: "tool_1",
		ensureFresh: () => plan.refresh?.ensureFresh() ?? Promise.resolve(undefined),
	};
	const [tool] = buildMcpToolDefinitions([entry]);
	if (tool === undefined) throw new Error("expected MCP tool definition");
	const call = () =>
		tool.execute("tc-step-up", { value: "x" }, undefined, undefined, testContext() as ExtensionToolContext).then(
			() => "called",
			(error: unknown) =>
				isMcpNeedsAuthError(error) && causeKinds(error).includes("insufficient_scope")
					? "needs_auth"
					: `other: ${String(error)}`,
		);
	return { connection, call };
}

describe("a 403 insufficient_scope leads to a sign-in with the larger scope set (D-06)", () => {
	it("legacy era: the tool call reports needs_auth without a refresh, and the next sign-in grants read and write", async () => {
		// `--as-scopes=read,write`: no offline_access on offer (D-10), so only the D-06 union is under test.
		const fixture = await idp(["--insufficient-scope=tool_1:write", "--as-scopes=read,write"]);
		const { deps, store } = makeHarness(await agentDir(), fixture.mcpUrl, { oauth: { scopes: ["read"] } });
		await signIn(deps);
		const first = toolOn(deps);
		const refreshesBefore = (await fixture.getLog()).requests.filter((e) => e.grantType === "refresh_token").length;

		const outcome = await first.call();
		const refreshesAfter = (await fixture.getLog()).requests.filter((e) => e.grantType === "refresh_token").length;
		const stepUpScope = store.read()?.stepUpScope;
		const next = await signIn(deps).then(
			(url) => url.searchParams.get("scope")?.split(" ").sort(),
			(error: unknown) => `sign-in failed: ${String(error)}`,
		);
		const afterSignIn = store.read()?.stepUpScope;
		const retried = await toolOn(deps).call();

		expect({
			outcome,
			state: first.connection.state,
			refreshes: refreshesAfter - refreshesBefore,
			stepUpScope,
			next,
			afterSignIn,
			retried,
		}).toEqual({
			outcome: "needs_auth",
			state: "needs_auth",
			refreshes: 0,
			stepUpScope: "write",
			next: ["read", "write"],
			afterSignIn: undefined,
			retried: "called",
		});
	});

	it("modern era: the 403 is answered with needs_auth and no refresh", async () => {
		const fixture = protectedResource({ grantedScope: "read", requiredScope: "write" });
		globalThis.fetch = (input, init) => fixture.fetchFn(input instanceof Request ? input.url : input, init);
		const { deps, store } = makeHarness(await agentDir(), MCP_URL, { oauth: { clientId: "static-client" } });
		deps.flow = { fetchFn: fixture.fetchFn };
		const url = new URL(await runAuthStart(deps));
		await runAuthComplete(
			deps,
			`${url.searchParams.get("redirect_uri")}?code=c1&state=${url.searchParams.get("state")}`,
		);
		const plan = resolveServerAuth({ agentDir: deps.agentDir, config: deps.config, serverName: "fix" });

		const outcome = await modernHttpFetch(
			{ kind: "http", url: new URL(MCP_URL), authProvider: plan.provider, requestInit: undefined },
			new AbortController().signal,
		)(MCP_URL, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "write", arguments: {} },
			}),
		}).then(
			(response) => `resolved ${response.status}`,
			(error: unknown) => (isMcpNeedsAuthError(error) ? "needs_auth" : `other: ${String(error)}`),
		);

		expect({
			outcome,
			refreshes: fixture.tokenRequests("refresh_token").length,
			stepUpScope: store.read()?.stepUpScope,
		}).toEqual({ outcome: "needs_auth", refreshes: 0, stepUpScope: "write" });
	});
});

// D-10 at the step-up boundary: the fixture's authorization server lists offline_access by default, so the step-up
// sign-in requests it with the union of granted and challenged scopes.
describe("a step-up sign-in also requests offline_access where it is offered (D-10)", () => {
	it("legacy era: the next authorization URL carries read, write and offline_access", async () => {
		const fixture = await idp(["--insufficient-scope=tool_1:write"]);
		const { deps } = makeHarness(await agentDir(), fixture.mcpUrl, { oauth: { scopes: ["read"] } });
		await signIn(deps);
		expect(await toolOn(deps).call()).toBe("needs_auth");

		const next = new URL(await runAuthStart(deps));

		expect(next.searchParams.get("scope")?.split(" ").sort()).toEqual(["offline_access", "read", "write"]);
	});
});
