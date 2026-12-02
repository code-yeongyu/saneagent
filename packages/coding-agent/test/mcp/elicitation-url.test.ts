// URL-mode elicitation in both eras (D-53): senpi opens a URL only after the user chooses Open, never fetches it,
// rejects unsafe URLs before any dialog, and terminates locally when no human can answer.

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, UrlElicitationRequiredError } from "@modelcontextprotocol/sdk/types.js";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpRequestClient, mcpClientInfo } from "../../src/core/extensions/builtin/mcp/modern/client.ts";
import { parseInputs } from "../../src/core/extensions/builtin/mcp/modern/inputs.ts";
import { callMcpToolRequest } from "../../src/core/extensions/builtin/mcp/tool-client.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";
import { inputResult } from "./fixtures/mrtr-2026-server.ts";
import { waitForCondition } from "./fixtures/service-lifecycle.ts";

// test/setup.ts shadows the platform browser launchers with a recorder (senpi#7002); the real openBrowser
// path writes every opened URL there. Windows' rundll32 cannot be shadowed, so tests that choose Open skip there.
const record = process.env.SENPI_TEST_BROWSER_GUARD_RECORD ?? "";
const openedUrls = () => (existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : []);
const opens = it.skipIf(process.platform === "win32");
let URL_TARGET = "";
const urlInput = (url = URL_TARGET) => ({
	method: "elicitation/create",
	params: { mode: "url", message: "Sign in", url },
});
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
	await cleanupMrtrConnections();
});
beforeEach(() => {
	URL_TARGET = `https://idp.example.com/authorize?state=${randomUUID()}`;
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

	opens("opens the URL once, only after Open, and retries with a content-free accept", async () => {
		const { client, script, host } = await connect([inputResult("state-1", { signin: urlInput() })]);
		const consent: Array<{ choices: string[]; openedBefore: boolean }> = [];
		host.showExtensionSelector = async (_title: string, choices: string[]) => {
			consent.push({ choices, openedBefore: openedUrls().includes(URL_TARGET) });
			return "Open";
		};
		const result = await client.callTool({ name: "fixture" });
		expect(result.content).toEqual([{ type: "text", text: "final tool" }]);
		expect(consent).toEqual([{ choices: ["Open", "Decline", "Cancel"], openedBefore: false }]);
		await waitForCondition(() => openedUrls().includes(URL_TARGET), 5_000);
		expect(openedUrls().filter((url) => url === URL_TARGET)).toHaveLength(1);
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
		expect(openedUrls()).not.toContain(URL_TARGET);
		expect(script.requests[1]?.params?.inputResponses).toEqual({ signin: { action: "decline" } });
	});

	it("terminates locally without a human and opens nothing", async () => {
		const { client, script } = await connect([inputResult("state-1", { signin: urlInput() })], false, false);
		await expect(client.callTool({ name: "fixture" })).rejects.toMatchObject({
			code: "MCP_MRTR_PROCESSING_UNAVAILABLE",
		});
		expect(openedUrls()).not.toContain(URL_TARGET);
		expect(script.requests).toHaveLength(1);
	});
});

describe("legacy URL-mode elicitation", () => {
	async function legacy(choice: string | undefined, ui = true) {
		const select = vi.fn(async (_title: string, _choices: string[]) => {
			expect(openedUrls()).not.toContain(URL_TARGET);
			return choice;
		});
		const client = await createMcpRequestClient({
			protocol: { legacy: true },
			clientInfo: mcpClientInfo(),
			uiProvider: () => (ui ? { select, input: vi.fn() } : undefined),
			serverLabel: "acme",
		});
		const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		await client.connect(clientTransport);
		cleanup.push(() => Promise.all([client.close(), server.close()]));
		return { client, server, select };
	}
	const request = (url = URL_TARGET) => ({ mode: "url" as const, message: "Sign in", url, elicitationId: "e-1" });

	opens("declares URL mode and answers accept only after Open", async () => {
		const { server, select } = await legacy("Open");
		expect(server.getClientCapabilities()?.elicitation).toEqual({ form: {}, url: {} });
		expect(await server.elicitInput(request())).toEqual({ action: "accept" });
		expect(select.mock.calls.map((call) => call[1])).toEqual([["Open", "Decline", "Cancel"]]);
		expect(select.mock.calls[0]?.[0].split("\n")[0]).toContain("acme");
		await waitForCondition(() => openedUrls().includes(URL_TARGET), 5_000);
	});

	it("rejects an unsafe URL before any dialog", async () => {
		const { server, select } = await legacy("Open");
		await expect(server.elicitInput(request("http://example.com/x"))).rejects.toMatchObject({
			code: ErrorCode.InvalidParams,
		});
		expect(select).not.toHaveBeenCalled();
	});

	opens("answers -32042 with consent and a tool result asking for a retry", async () => {
		const { client, server } = await legacy("Open");
		server.setRequestHandler(CallToolRequestSchema, async () => {
			throw new UrlElicitationRequiredError([request()]);
		});
		const result = await callMcpToolRequest(client, { name: "fixture" }, undefined);
		expect(result).toMatchObject({ isError: true, content: [{ type: "text" }] });
		expect(JSON.stringify(result)).not.toContain("idp.example.com");
		await waitForCondition(() => openedUrls().includes(URL_TARGET), 5_000);
		expect(openedUrls().filter((url) => url === URL_TARGET)).toHaveLength(1);
	});

	it("keeps the -32042 error when no human can answer", async () => {
		const { client, server } = await legacy(undefined, false);
		server.setRequestHandler(CallToolRequestSchema, async () => {
			throw new UrlElicitationRequiredError([request()]);
		});
		await expect(callMcpToolRequest(client, { name: "fixture" }, undefined)).rejects.toMatchObject({ code: -32042 });
		expect(openedUrls()).not.toContain(URL_TARGET);
	});
});
