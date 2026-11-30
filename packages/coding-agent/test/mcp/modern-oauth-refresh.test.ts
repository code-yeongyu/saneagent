import { afterEach, expect, it } from "vitest";
import { runAuthComplete, runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { McpService } from "../../src/core/extensions/builtin/mcp/service.ts";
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
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

const refreshes = async (fixture: Awaited<ReturnType<typeof idp>>) =>
	(await fixture.getLog()).requests.filter((entry) => entry.grantType === "refresh_token").length;

// MCP conformance D-25: a modern server that rejects an access token it revoked early (the stored copy still looks
// valid) gets one locked refresh and one resend, as on the legacy era, instead of "use /mcp auth-start".
it("refreshes once and resends when a modern server rejects the stored access token", async () => {
	const fixture = await idp(["--modern"]);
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
	expect(connection?.state).toBe("connected");
	await harness.store.update((current) => ({
		...current,
		accessToken: "AT_REVOKED_EARLY",
		expiresAt: Date.now() + 3_600_000,
	}));
	const before = await refreshes(fixture);

	const result = await connection?.client.callTool({ name: "fixture" });

	expect(result?.content).toEqual([{ type: "text", text: "final tool" }]);
	expect((await refreshes(fixture)) - before).toBe(1);
	expect(harness.store.read()?.accessToken).not.toBe("AT_REVOKED_EARLY");
	expect(connection?.state).toBe("connected");
});
