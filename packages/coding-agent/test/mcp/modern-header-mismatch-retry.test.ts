import { expect, it } from "vitest";
import { openHeaderFixture } from "./fixtures/header-http-server.ts";

const annotatedEcho = {
	name: "echo",
	inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
};

// MCP conformance D-28: after a server adds an x-mcp-header annotation, a HeaderMismatch (-32020) answer makes the client
// list tools again and resend once with the header, instead of failing every call until the next reconnect.
it("re-lists tools once and resends after a HeaderMismatch", async () => {
	const fixture = await openHeaderFixture([{ name: "echo", inputSchema: { type: "object" } }], {
		requiredHeader: "Mcp-Param-Region",
	});
	try {
		await fixture.client.listTools();
		fixture.tools.splice(0, 1, annotatedEcho);
		const before = fixture.requests.length;
		await fixture.client.callTool({ name: "echo", arguments: { region: "eu" } });
		const wire = fixture.requests.slice(before);
		expect(wire.map(({ message }) => message.method)).toEqual(["tools/call", "tools/list", "tools/call"]);
		expect(wire.at(-1)?.headers["mcp-param-region"]).toBe("eu");
		expect(wire[0]?.message.id).not.toBe(wire[2]?.message.id);
	} finally {
		await fixture.close();
	}
});

// MCP conformance D-28: the retry is bounded to one re-list and one resend; the second -32020 is the server error.
it("stops after one re-list when the server keeps answering HeaderMismatch", async () => {
	const fixture = await openHeaderFixture([{ name: "echo", inputSchema: { type: "object" } }], {
		requiredHeader: "Mcp-Param-Region",
	});
	try {
		await fixture.client.listTools();
		const before = fixture.requests.length;
		await expect(fixture.client.callTool({ name: "echo", arguments: { region: "eu" } })).rejects.toMatchObject({
			code: "MCP_MRTR_SERVER_ERROR",
			remoteCode: -32020,
		});
		const wire = fixture.requests.slice(before).map(({ message }) => message.method);
		expect(wire).toEqual(["tools/call", "tools/list", "tools/call"]);
	} finally {
		await fixture.close();
	}
});
