import { afterEach, expect, it } from "vitest";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";

afterEach(cleanupMrtrConnections);

// MCP conformance D-26: with no private form in play, a modern server's JSON-RPC error text is what the user and the
// model need to correct the call, as on the legacy era; it must not collapse into a bare remote code.
it("surfaces a modern server's JSON-RPC error message", async () => {
	const { client } = await connect([], false, true, undefined, (script) => {
		script.applicationError = { code: -32602, message: "Unknown tool: nope" };
	});
	await expect(client.callTool({ name: "nope" })).rejects.toThrow("Unknown tool: nope");
});

// MCP conformance D-26: an HTTP failure names its status, so a rate limit reads differently from a broken stream.
it("names the HTTP status of a failed modern request", async () => {
	const { client } = await connect([], false, true, undefined, (script) => {
		script.applicationHttpFailure = { status: 429, body: "slow down" };
	});
	await expect(client.callTool({ name: "fixture" })).rejects.toThrow(/\b429\b/);
});
