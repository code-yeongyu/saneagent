// URL-mode elicitation in both eras (D-53): senpi opens a URL only after the user chooses Open, never fetches it,
// rejects unsafe URLs before any dialog, and terminates locally when no human can answer.

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, UrlElicitationRequiredError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMcpRequestClient } from "../../src/core/extensions/builtin/mcp/modern/client.ts";
import { parseInputs } from "../../src/core/extensions/builtin/mcp/modern/inputs.ts";
import { callMcpToolRequest } from "../../src/core/extensions/builtin/mcp/tool-client.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";
import { inputResult } from "./fixtures/mrtr-2026-server.ts";

const events = vi.hoisted(() => [] as string[]);
const opened = vi.hoisted(() => vi.fn((url: string) => events.push(`open ${url}`)));
vi.mock("../../src/utils/open-browser.ts", () => ({ openBrowser: opened }));

const URL_TARGET = "https://idp.example.com/authorize?state=1";
const urlInput = (url = URL_TARGET) => ({
	method: "elicitation/create",
	params: { mode: "url", message: "Sign in", url },
});
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
	await cleanupMrtrConnections();
	opened.mockClear();
	events.length = 0;
});

describe("modern URL-mode inputs", () => {
	it.each([{}, { elicitationId: "pre-2026 id" }])("parses a URL request with %j", (extra) => {
		const inputs = parseInputs({
			inputRequests: { signin: { ...urlInput(), params: { ...urlInput().params, ...extra } } },
		});
		const params = inputs?.get("signin")?.params;
		expect(params?.mode).toBe("url");
		expect(params && "url" in params ? params.url.href : undefined).toBe(URL_TARGET);
	});

	it.each([
		"http://example.com/x",
		"https://user:pw@example.com/",
		"ftp://example.com/x",
		`https://e.com/${"a".repeat(2050)}`,
	])("rejects %s before any dialog", (url) => {
		expect(() => parseInputs({ inputRequests: { signin: urlInput(url) } })).toThrow(
			expect.objectContaining({ code: "MCP_MRTR_INVALID_INPUT" }),
		);
	});

	it("opens the URL once, only after Open, and retries with a content-free accept", async () => {
		const { client, script, host } = await connect([inputResult("state-1", { signin: urlInput() })]);
		host.showExtensionSelector = async (_title: string, choices: string[]) => {
			events.push(`consent ${choices.join("/")}`);
			return "Open";
		};
		const result = await client.callTool({ name: "fixture" });
		expect(result.content).toEqual([{ type: "text", text: "final tool" }]);
		expect(events).toEqual(["consent Open/Decline/Cancel", `open ${URL_TARGET}`]);
		expect(script.requests[1]?.params).toMatchObject({ requestState: "state-1" });
		expect(script.requests[1]?.params?.inputResponses).toEqual({ signin: { action: "accept" } });
		expect(script.requests[0]?.params).toHaveProperty(["_meta", "io.modelcontextprotocol/clientCapabilities"], {
			elicitation: { form: {}, url: {} },
		});
	});

	it("sends decline and opens nothing when the user declines", async () => {
		const { client, script, host } = await connect([inputResult("state-1", { signin: urlInput() })]);
		host.showExtensionSelector = async () => "Decline";
		await client.callTool({ name: "fixture" });
		expect(opened).not.toHaveBeenCalled();
		expect(script.requests[1]?.params?.inputResponses).toEqual({ signin: { action: "decline" } });
	});

	it("terminates locally without a human and opens nothing", async () => {
		const { client, script } = await connect([inputResult("state-1", { signin: urlInput() })], false, false);
		await expect(client.callTool({ name: "fixture" })).rejects.toMatchObject({
			code: "MCP_MRTR_PROCESSING_UNAVAILABLE",
		});
		expect(opened).not.toHaveBeenCalled();
		expect(script.requests).toHaveLength(1);
	});
});

describe("legacy URL-mode elicitation", () => {
	async function legacy(choice: string | undefined, ui = true) {
		const select = vi.fn(async (_title: string, choices: string[]) => {
			events.push(`consent ${choices.join("/")}`);
			return choice;
		});
		const client = await createMcpRequestClient(
			{ legacy: true },
			() => (ui ? { select, input: vi.fn() } : undefined),
			undefined,
			undefined,
			"acme",
		);
		const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		cleanup.push(() => Promise.all([client.close(), server.close()]));
		return { client, server, select };
	}
	const request = (url = URL_TARGET) => ({ mode: "url" as const, message: "Sign in", url, elicitationId: "e-1" });

	it("declares URL mode and answers accept only after Open", async () => {
		const { server, select } = await legacy("Open");
		expect(server.getClientCapabilities()?.elicitation).toEqual({ form: {}, url: {} });
		expect(await server.elicitInput(request())).toEqual({ action: "accept" });
		expect(events).toEqual(["consent Open/Decline/Cancel", `open ${URL_TARGET}`]);
		expect(select.mock.calls[0]?.[0].split("\n")[0]).toContain("acme");
	});

	it("rejects an unsafe URL before any dialog", async () => {
		const { server, select } = await legacy("Open");
		await expect(server.elicitInput(request("http://example.com/x"))).rejects.toMatchObject({
			code: ErrorCode.InvalidParams,
		});
		expect(select).not.toHaveBeenCalled();
		expect(opened).not.toHaveBeenCalled();
	});

	it("answers -32042 with consent and a tool result asking for a retry", async () => {
		const { client, server } = await legacy("Open");
		server.setRequestHandler(CallToolRequestSchema, async () => {
			throw new UrlElicitationRequiredError([request()]);
		});
		const result = await callMcpToolRequest(client, { name: "fixture" }, undefined);
		expect(result).toMatchObject({ isError: true, content: [{ type: "text" }] });
		expect(opened).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(result)).not.toContain("idp.example.com");
	});

	it("keeps the -32042 error when no human can answer", async () => {
		const { client, server } = await legacy(undefined, false);
		server.setRequestHandler(CallToolRequestSchema, async () => {
			throw new UrlElicitationRequiredError([request()]);
		});
		await expect(callMcpToolRequest(client, { name: "fixture" }, undefined)).rejects.toMatchObject({ code: -32042 });
		expect(opened).not.toHaveBeenCalled();
	});
});
