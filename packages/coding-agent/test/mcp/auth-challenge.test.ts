import { afterEach, describe, expect, it, vi } from "vitest";
import { parseMcpAuthChallenge, respondToAuthChallenge } from "../../src/core/extensions/builtin/mcp/auth/challenge.ts";
import { beginAuthorization, finishAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { McpOAuthProvider } from "../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpRefreshManager } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { agentDir, cleanups } from "./fixtures/oauth-headless-harness.ts";
import { CHALLENGE_PRM_URL, MCP_URL, protectedResource } from "./fixtures/oauth-protected-resource.ts";

// X-1 challenge contract (RFC 6750 section 3, RFC 9728 section 5.1, MCP spec 2026-07-28 Step-Up Authorization Flow):
// one function decides what a 401/403 means. A 401 refreshes through the locked manager or needs sign-in; a 403
// insufficient_scope never refreshes, persists the step-up scope and is offered once per operation per window.

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

const challenge = (status: 401 | 403, header?: string): Response =>
	new Response(null, { status, headers: header === undefined ? {} : { "WWW-Authenticate": header } });

async function signedIn(options: { stale?: boolean; refreshToken?: boolean } = {}) {
	const fixture = protectedResource({ grantedScope: "read" });
	const store = new McpTokenStore({ agentDir: await agentDir(), serverName: "ch", serverUrl: MCP_URL });
	const provider = new McpOAuthProvider({
		serverName: "ch",
		serverUrl: MCP_URL,
		store,
		clientId: "static-client",
		redirectUrl: "http://127.0.0.1:8123/callback",
	});
	await beginAuthorization(provider, { fetchFn: fixture.fetchFn });
	await finishAuthorization(provider, "code-1", { fetchFn: fixture.fetchFn });
	await store.update((current) => ({
		...current,
		...(options.stale === true ? { expiresAt: 0 } : {}),
		...(options.refreshToken === false ? { refreshToken: undefined } : {}),
	}));
	const refresh = new McpRefreshManager(provider, { fetchFn: fixture.fetchFn });
	return { fixture, store, provider, refresh };
}

describe("parseMcpAuthChallenge", () => {
	it.each([
		[
			"a 401 with resource_metadata and scope",
			challenge(401, `Bearer resource_metadata="${CHALLENGE_PRM_URL}", scope="files:read"`),
			{ status: 401, resourceMetadataUrl: CHALLENGE_PRM_URL, scope: "files:read" },
		],
		[
			"a 403 insufficient_scope",
			challenge(403, 'Bearer error="insufficient_scope", scope="write"'),
			{ status: 403, error: "insufficient_scope", scope: "write" },
		],
		["a non-Bearer challenge", challenge(401, 'Basic realm="x"'), undefined],
		["a 403 without a challenge", challenge(403), undefined],
		["a 200", new Response(null, { status: 200 }), undefined],
	])("%s", async (_case, response, expected) => {
		expect(await parseMcpAuthChallenge(response)).toEqual(expected);
	});
});

describe("respondToAuthChallenge", () => {
	it("#given a 401 and a refresh token #then the locked manager refreshes and the caller retries once", async () => {
		const { fixture, store, provider, refresh } = await signedIn({ stale: true });
		const before = store.read()?.accessToken;
		const header = `Bearer resource_metadata="${CHALLENGE_PRM_URL}"`;

		const outcome = await respondToAuthChallenge({
			provider,
			refresh,
			response: challenge(401, header),
			replayable: true,
			operation: "tools/call:read",
		});

		expect(outcome).toBe("retry");
		expect(store.read()?.accessToken).not.toBe(before);
		expect(fixture.tokenRequests("refresh_token")).toHaveLength(1);
		expect(provider.lastChallenge()).toEqual({ status: 401, resourceMetadataUrl: CHALLENGE_PRM_URL });
	});

	it("#given a 401 on an operation that cannot be resent #then the token is refreshed but not retried", async () => {
		const { provider, refresh } = await signedIn({ stale: true });

		await expect(
			respondToAuthChallenge({
				provider,
				refresh,
				response: challenge(401, "Bearer"),
				replayable: false,
				operation: "tools/call:x",
			}),
		).resolves.toBe("refreshed");
	});

	it.each([
		["no refresh token", { refreshToken: false }, false],
		["a 401 on the resend after a refresh", { stale: true }, true],
	])("#given %s #then the server needs sign-in", async (_case, seed, retried) => {
		const { fixture, provider, refresh } = await signedIn(seed);

		await expect(
			respondToAuthChallenge({
				provider,
				refresh,
				response: challenge(401, "Bearer"),
				replayable: true,
				retried,
				operation: "tools/call:x",
			}),
		).rejects.toMatchObject({ oauthKind: "needs_auth", terminal: true });
		expect(fixture.tokenRequests("refresh_token")).toEqual([]);
	});

	it("#given 403 insufficient_scope #then no refresh, the step-up scope is persisted, and a repeat inside the window is not offered again", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));
		const { fixture, store, provider, refresh } = await signedIn();
		const respond = (scope: string) =>
			respondToAuthChallenge({
				provider,
				refresh,
				response: challenge(403, `Bearer error="insufficient_scope", scope="${scope}"`),
				replayable: true,
				operation: "tools/call:write_file",
			});

		await expect(respond("write")).rejects.toMatchObject({ oauthKind: "insufficient_scope", terminal: true });
		await expect(respond("admin")).rejects.toMatchObject({ oauthKind: "step_up_exhausted", terminal: false });
		vi.setSystemTime(new Date("2026-11-30T12:10:01Z"));
		await expect(respond("admin")).rejects.toMatchObject({ oauthKind: "insufficient_scope" });

		expect(store.read()?.stepUpScope).toBe("write admin");
		expect(fixture.tokenRequests("refresh_token")).toEqual([]);
	});

	it.each([
		["a 403 without a Bearer challenge", challenge(403)],
		["a 403 with another error", challenge(403, 'Bearer error="invalid_request"')],
	])("#given %s #then it is not an authorization answer", async (_case, response) => {
		const { provider, refresh } = await signedIn();

		await expect(
			respondToAuthChallenge({ provider, refresh, response, replayable: true, operation: "tools/call:x" }),
		).resolves.toBe("not-auth");
	});
});
