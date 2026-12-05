import { afterEach, describe, expect, it } from "vitest";
import { runAuthStart } from "../../src/core/extensions/builtin/mcp/auth/commands-auth.ts";
import { agentDir, cleanups, idp, makeHarness } from "./fixtures/oauth-headless-harness.ts";

// D-03 protocol contract (MCP spec 2026-07-28 authorization server discovery MUST, RFC 9728 section 5.1): with nothing
// stored and no prior connect, `/mcp auth-start` learns the protected resource metadata URL from the server's 401
// challenge (one unauthenticated probe) before any metadata lookup, and records the URL it used.

afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

describe("/mcp auth-start follows the resource_metadata URL of the server's 401 challenge (D-03)", () => {
	it("#given metadata published only at the challenge's URL #then one unauthenticated probe precedes the metadata lookup at that URL", async () => {
		const fixture = await idp(["--prm-path=/meta/prm.json", "--no-well-known"]);
		const { deps, store } = makeHarness(await agentDir(), fixture.mcpUrl);

		const url = new URL(await runAuthStart(deps));

		const traffic = (await fixture.getLog()).requests
			.filter((entry) => entry.path === "/mcp" || entry.note === "protected-resource-metadata")
			.map((entry) =>
				entry.path === "/mcp" ? `${entry.method} /mcp ${entry.authorization}` : `${entry.method} ${entry.path}`,
			);
		expect({
			authorize: `${url.origin}${url.pathname}`,
			firstRequests: traffic.slice(0, 2),
			probes: traffic.filter((entry) => entry === "POST /mcp none").length,
			recorded: store.read()?.discoveryState?.resourceMetadataUrl,
		}).toEqual({
			authorize: `${fixture.baseUrl}/authorize`,
			firstRequests: ["POST /mcp none", "GET /meta/prm.json"],
			probes: 1,
			recorded: `${fixture.baseUrl}/meta/prm.json`,
		});
	});
});
