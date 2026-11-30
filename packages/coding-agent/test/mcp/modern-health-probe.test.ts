import { afterEach, expect, it, vi } from "vitest";
import { ensureMcpToolCallConnection } from "../../src/core/extensions/builtin/mcp/health.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";

afterEach(async () => {
	vi.useRealTimers();
	await cleanupMrtrConnections();
});

// MCP conformance D-23: 2026-07-28 removed ping and a modern server answers it -32601. The pre-call health check
// must not send it, or every call after 30 s of quiet degrades the connection and tears it down to reconnect.
it("checks a quiet modern connection without ping and keeps the same connection", async () => {
	const { client, connection, script } = await connect([]);
	const methods: string[] = [];
	script.onRequest = async (request) => {
		methods.push(request.method);
	};
	const states: string[] = [];
	connection.onStateChange((event) => {
		states.push(event.state);
	});
	const generation = connection.generation;
	vi.useFakeTimers({ toFake: ["Date"] });
	for (let call = 0; call < 2; call++) {
		vi.setSystemTime(Date.now() + 31_000);
		await ensureMcpToolCallConnection(connection);
		await client.callTool({ name: "fixture" });
	}
	expect(methods).not.toContain("ping");
	expect(methods.filter((method) => method === "tools/call")).toHaveLength(2);
	expect(states).toEqual([]);
	expect(connection.state).toBe("connected");
	expect(connection.generation).toBe(generation);
});
