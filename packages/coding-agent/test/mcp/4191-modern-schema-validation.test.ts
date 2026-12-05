import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cachedToolsToCatalogEntries, collectToolCatalog } from "../../src/core/extensions/builtin/mcp/catalog.ts";
import {
	collectServerCatalogForCache,
	readMcpCatalogCache,
	writeMcpCachedServer,
} from "../../src/core/extensions/builtin/mcp/catalog-cache.ts";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import {
	buildMcpToolDefinitions,
	executeMcpCatalogEntry,
} from "../../src/core/extensions/builtin/mcp/expose/register.ts";
import { compileModernSchema } from "../../src/core/extensions/builtin/mcp/modern/tool-schema.ts";
import { createMcpInvocationResolver } from "../../src/core/extensions/builtin/mcp/invocation.ts";
import { callMcpToolRequest } from "../../src/core/extensions/builtin/mcp/tool-client.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";
import { cleanupRoots, makeRoot } from "./fixtures/service-lifecycle.ts";

const roots: Array<() => Promise<void>> = [];
afterEach(async () => {
	await cleanupMrtrConnections();
	await cleanupRoots(roots);
});

// senpi#4191: validate the real modern wire data, not an object-shaped substitute.
describe("modern schema validation", () => {
	it.each([
		{ schema: { type: "null" }, value: null },
		{ schema: { type: "boolean" }, value: false },
		{ schema: { type: "number" }, value: 0 },
		{ schema: { type: "string" }, value: "" },
		{ schema: { type: "array", prefixItems: [{ type: "integer" }], items: false }, value: [1] },
		{ schema: true, value: { any: [false, null] } },
	])("accepts structuredContent $value against $schema", async ({ schema, value }) => {
		const { connection } = await connect([{ content: [], structuredContent: value }], false, false);
		const result = await callMcpToolRequest(connection.client, { name: "fixture" }, schema);
		expect(result.structuredContent).toEqual(value);
	});

	it.each([
		{ schema: { type: "number" }, result: { structuredContent: "0" } },
		{ schema: { type: "null" }, result: {} },
		{ schema: false, result: { structuredContent: null } },
		{
			schema: { type: "array", prefixItems: [{ type: "integer" }], items: false },
			result: { structuredContent: [1, 2] },
		},
	])("rejects missing or invalid structured output without coercion", async ({ schema, result }) => {
		const { connection } = await connect([{ content: [], ...result }], false, false);
		await expect(callMcpToolRequest(connection.client, { name: "fixture" }, schema)).rejects.toMatchObject({
			code: "MCP_OUTPUT_SCHEMA_MISMATCH",
		});
	});

	it("does not require structured output on an execution error", async () => {
		const { connection } = await connect([{ content: [], isError: true }], false, false);
		await expect(callMcpToolRequest(connection.client, { name: "fixture" }, false)).resolves.toMatchObject({
			isError: true,
		});
	});

	it.each([
		{ schema: { $schema: "http://json-schema.org/draft-04/schema#" }, code: "MCP_SCHEMA_UNSUPPORTED_DIALECT" },
		{ schema: { $schema: "https://example.invalid/dialect" }, code: "MCP_SCHEMA_UNSUPPORTED_DIALECT" },
		{ schema: { $ref: "https://example.invalid/schema" }, code: "MCP_SCHEMA_INVALID" },
		{ schema: { type: "bogus" }, code: "MCP_SCHEMA_INVALID" },
	])("drops only the unsupported definition at discovery: $code", async ({ schema, code }) => {
		const { connection, script, logger } = await connect([], false, false);
		script.tools = [
			{ name: "before", inputSchema: true },
			{ name: "unsupported", inputSchema: schema },
			{ name: "after", inputSchema: { type: "object" } },
		];
		const entries = await collectToolCatalog("fixture", connection, normalizeServer({ command: "unused" }));
		expect(entries.map((entry) => entry.tool)).toEqual(["before", "after"]);
		expect(connection.skippedTools.get("unsupported")).toBe(code);
		expect(logger.getRingBuffer().filter((line) => line.includes("unsupported") && line.includes(code))).toHaveLength(
			1,
		);
	});

	// D-40: 2020-12 is the default, not the only dialect; draft-07/06 and 2019-09 tools stay usable,
	// each validated by its own engine, and a skipped tool is reported through the server log, not the console.
	it("lists and validates tools that declare draft-07, draft-06 or 2019-09 and skips other dialects", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { connection, script, logger } = await connect([], false, false);
		const card = { type: "object", properties: { card: { type: "string" }, billing: { type: "string" } } };
		script.tools = [
			{
				name: "draft7",
				inputSchema: {
					$schema: "http://json-schema.org/draft-07/schema#",
					...card,
					dependencies: { card: ["billing"] },
				},
			},
			{
				name: "draft6",
				inputSchema: {
					$schema: "http://json-schema.org/draft-06/schema#",
					...card,
					dependencies: { card: ["billing"] },
				},
			},
			{
				name: "draft2019",
				inputSchema: {
					$schema: "https://json-schema.org/draft/2019-09/schema",
					...card,
					dependentRequired: { card: ["billing"] },
				},
			},
			{ name: "draft4", inputSchema: { $schema: "http://json-schema.org/draft-04/schema#", ...card } },
		];
		const entries = await collectToolCatalog("fixture", connection, normalizeServer({ command: "unused" }));
		const tools = buildMcpToolDefinitions(entries);
		expect(tools.map((tool) => tool.name).sort()).toEqual([
			"mcp_fixture_draft2019",
			"mcp_fixture_draft6",
			"mcp_fixture_draft7",
		]);
		for (const tool of tools) {
			const call = (args: ToolCall["arguments"]) =>
				validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args });
			expect(() => call({ card: "4111" })).toThrow();
			expect(() => call({ card: "4111", billing: "addr" })).not.toThrow();
		}
		expect(warn).not.toHaveBeenCalled();
		const skipped = logger.getRingBuffer().filter((line) => line.includes("draft4"));
		expect(skipped).toHaveLength(1);
		expect(skipped[0]).toContain("MCP_SCHEMA_UNSUPPORTED_DIALECT");
		expect([...connection.skippedTools]).toEqual([["draft4", "MCP_SCHEMA_UNSUPPORTED_DIALECT"]]);
	});

	it("reports the argument path and keyword so the model can correct a modern call", async () => {
		const { connection, script } = await connect([], false, false);
		script.tools = [
			{
				name: "fixture",
				inputSchema: {
					type: "object",
					properties: { count: { type: "integer" } },
					required: ["count"],
				},
			},
		];
		const entries = await collectToolCatalog("fixture", connection, normalizeServer({ command: "unused" }));
		const tool = buildMcpToolDefinitions(entries)[0];
		if (!tool) throw new Error("Expected fixture");
		for (const [args, keyword] of [
			[{ count: "private-value" }, "type"],
			[{}, "required"],
		] as const) {
			let message = "";
			try {
				validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args });
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain("count:");
			expect(message).toContain(keyword);
			expect(message).not.toContain("private-value");
		}
		expect(script.requests).toEqual([]);
	});

	it("uses the live modern era for a pre-upgrade cache without the modern flag", async () => {
		const { connection, script } = await connect([], false, false);
		script.tools = [
			{
				name: "fixture",
				inputSchema: { type: "object", properties: { count: { type: "integer" } }, additionalProperties: false },
			},
		];
		const { modern: _modern, ...oldCache } = await collectServerCatalogForCache(
			connection,
			{ requestTimeoutMs: 10_000 },
			"schema-config",
		);
		const entries = cachedToolsToCatalogEntries("fixture", oldCache, connection, 10_000, async () => {});
		const tool = buildMcpToolDefinitions(entries)[0];
		if (!tool) throw new Error("Expected fixture");
		expect(() =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "call",
				name: tool.name,
				arguments: { count: "3" },
			}),
		).toThrow();
		expect(() =>
			validateToolArguments(tool, {
				type: "toolCall",
				id: "call",
				name: tool.name,
				arguments: { count: 3, extra: true },
			}),
		).toThrow();
	});

	it("refuses a newly invalid current schema without dispatching or throwing", async () => {
		const { connection, script, logger } = await connect([], false, false);
		script.tools = [{ name: "fixture", inputSchema: true }];
		const [offered] = await collectToolCatalog("fixture", connection, normalizeServer({ command: "unused" }));
		if (!offered) throw new Error("Expected fixture");
		const resolver = createMcpInvocationResolver({
			owner: {},
			sink: { logger },
			configuration: "fixture",
			contextRequired: false,
			isCurrent: () => true,
			ready: async () => {},
			current: () => ({ ...offered, schema: { type: "bogus" } }),
		});
		const result = await executeMcpCatalogEntry({ ...offered, invocation: resolver }, {}, undefined, undefined);
		expect(result).toMatchObject({ details: { error: { kind: "schema_changed", tool: "fixture" } } });
		expect(script.requests).toEqual([]);
	});

	it("enforces ref siblings and unevaluatedProperties without rewriting arguments", async () => {
		const { connection, script } = await connect([], false, false);
		script.tools = [
			{
				name: "fixture",
				inputSchema: {
					$defs: { count: { type: "integer", minimum: 0 } },
					type: "object",
					properties: { count: { $ref: "#/$defs/count", maximum: 5 } },
					unevaluatedProperties: false,
				},
			},
		];
		const entries = await collectToolCatalog("fixture", connection, normalizeServer({ command: "unused" }));
		const tool = buildMcpToolDefinitions(entries)[0];
		if (!tool) throw new Error("Expected fixture");
		const invalid: ToolCall["arguments"][] = [{ count: 6 }, { count: "3" }, { count: 3, extra: 1 }];
		for (const args of invalid) {
			expect(() =>
				validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args }),
			).toThrow();
		}
		expect(script.requests).toEqual([]);
	});

	it("round trips raw schemas and protocol era through the persistent cache", async () => {
		const root = makeRoot("schema-cache", roots);
		const { connection, script } = await connect([{ content: [], structuredContent: false }], false, false);
		script.tools = [{ name: "fixture", inputSchema: true, outputSchema: { type: "boolean" } }];
		const catalog = await collectServerCatalogForCache(connection, { requestTimeoutMs: 10_000 }, "schema-config");
		await writeMcpCachedServer(root.agentDir, "fixture", catalog);
		const cached = (await readMcpCatalogCache(root.agentDir)).servers.fixture;
		expect(cached?.tools).toEqual(catalog.tools);
		if (!cached) throw new Error("Missing cached catalog");
		const entries = cachedToolsToCatalogEntries("fixture", cached, connection, 10_000, async () => {});
		const entry = entries[0];
		if (!entry) throw new Error("Expected cached fixture");
		const result = await executeMcpCatalogEntry(entry, {}, undefined, undefined);
		expect(result.content).toEqual([{ type: "text", text: "false" }]);
	});

	it("bounds schema depth and isolates identical schema identifiers", () => {
		let deep: Record<string, unknown> = { type: "object" };
		for (let index = 0; index < 70; index++) deep = { allOf: [deep] };
		expect(() => compileModernSchema(deep)).toThrow(expect.objectContaining({ code: "MCP_SCHEMA_LIMIT" }));
		const first = compileModernSchema({ $id: "urn:test:schema", const: 1 });
		const second = compileModernSchema({ $id: "urn:test:schema", const: 2 });
		expect([first(1), first(2), second(1), second(2)]).toEqual([true, false, false, true]);
	});

	// Every catalog cache read parses fresh objects; recompiling them on each read stalled interactive startup.
	it("reuses the compiled validator for an equal schema from a fresh parse", () => {
		const raw = JSON.stringify({ type: "object", properties: { count: { type: "integer" } } });
		expect(compileModernSchema(JSON.parse(raw))).toBe(compileModernSchema(JSON.parse(raw)));
	});
});
