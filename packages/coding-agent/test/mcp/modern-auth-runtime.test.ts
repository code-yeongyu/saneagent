import { afterEach, expect, it, vi } from "vitest";
import { runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { McpRefreshManager } from "../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { AuthError } from "../../src/core/extensions/builtin/mcp/errors.ts";
import { McpMrtrError } from "../../src/core/extensions/builtin/mcp/modern/errors.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
import type { IdpLog } from "./fixtures/spawn-idp.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";
import {
	agentDir,
	cleanups,
	followAuthorize,
	idp,
	makeHarness,
	writeMcpConfig,
} from "./fixtures/oauth-headless-harness.ts";
import { capturingPi } from "./fixtures/register-call.ts";

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
	await cleanupMrtrConnections();
});

const refreshes = (log: IdpLog) => log.requests.filter((entry) => entry.grantType === "refresh_token").length;
const calls = (log: IdpLog) =>
	log.requests.filter((entry) => entry.rpcMethod === "tools/call").length +
	log.rejectedMcpMethods.filter((method) => method === "tools/call").length;

async function signedInModernServer(idpArgs: string[]) {
	const fixture = await idp(["--modern", ...idpArgs]);
	const dir = await agentDir();
	const harness = makeHarness(dir, fixture.mcpUrl);
	await runAuthComplete(harness.deps, await followAuthorize(await runAuthStart(harness.deps)));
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
	const connection = service.getConnection("fix");
	if (connection?.state !== "connected") throw new Error(`fixture server not connected: ${connection?.state}`);
	return { fixture, harness, connection, before: await fixture.getLog() };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected the call to fail");
		},
		(error: unknown) => error,
	);
}

// MCP conformance D-25: a modern server that revokes an access token early (no expires_in, so only the 401 shows it)
// gets one locked refresh and one resend of the same call, as on the legacy era.
it("refreshes once and resends a first-round call the server rejected with 401", async () => {
	const { fixture, connection, before } = await signedInModernServer(["--no-expires-in", "--revoke-on", "tools/call"]);

	const result = await connection.client.callTool({ name: "fixture" });

	const log = await fixture.getLog();
	expect(result.content).toEqual([{ type: "text", text: "final tool" }]);
	expect(refreshes(log) - refreshes(before)).toBe(1);
	expect(calls(log) - calls(before)).toBe(2);
	expect(connection.state).toBe("connected");
});

// MCP conformance D-25: a 403 that is not an OAuth challenge (here a server without OAuth) is an HTTP error with its
// status, not "needs authentication", and leaves the connection as it was.
it("reports a non-OAuth 403 as an HTTP failure and keeps the connection", async () => {
	const { client, connection } = await connect([], false, true, undefined, {
		setup: (script) => {
			script.applicationHttpFailure = { status: 403, body: "forbidden by gateway" };
		},
	});
	const error = await rejection(client.callTool({ name: "fixture" }));
	expect(error).not.toBeInstanceOf(AuthError);
	expect(error).toMatchObject({ code: "MCP_MRTR_TRANSPORT_FAILED", httpStatus: 403 });
	expect(connection.state).toBe("connected");
});

// MCP conformance D-25: once an input_required result was accepted, the continuation is bound to the credential that
// earned it; the refresh still runs (the next operation has a valid token) but nothing is resent.
it("refreshes but does not resend a continuation rejected with 401", async () => {
	const { fixture, harness, connection, before } = await signedInModernServer([
		"--modern-state-round",
		"--revoke-on",
		"continuation",
	]);
	await harness.store.update((current) => ({ ...current, expiresAt: Date.now() + 60_000 }));

	const error = await rejection(connection.client.callTool({ name: "fixture" }));

	const log = await fixture.getLog();
	expect(error).toBeInstanceOf(McpMrtrError);
	expect(error).toMatchObject({ code: "MCP_MRTR_CONTEXT_CHANGED" });
	expect(refreshes(log) - refreshes(before)).toBe(1);
	expect(calls(log) - calls(before)).toBe(2);
});

// MCP conformance D-25: the baseline moves only to the credential the operation's own refresh produced; a logout that
// lands between the refresh and the resend still ends the operation without a resend.
it("does not resend when the sign-in is cleared between the refresh and the resend", async () => {
	const { fixture, harness, connection, before } = await signedInModernServer(["--revoke-on", "tools/call"]);
	await harness.store.update((current) => ({ ...current, expiresAt: Date.now() + 60_000 }));
	const refresh = McpRefreshManager.prototype.refresh;
	vi.spyOn(McpRefreshManager.prototype, "refresh").mockImplementation(async function (
		this: McpRefreshManager,
		...args: Parameters<McpRefreshManager["refresh"]>
	) {
		const tokens = await refresh.apply(this, args);
		await harness.store.update(() => undefined);
		return tokens;
	});

	const error = await rejection(connection.client.callTool({ name: "fixture" }));

	const log = await fixture.getLog();
	expect(error).toMatchObject({ code: "MCP_MRTR_CONTEXT_CHANGED" });
	expect(refreshes(log) - refreshes(before)).toBe(1);
	expect(calls(log) - calls(before)).toBe(1);
});
