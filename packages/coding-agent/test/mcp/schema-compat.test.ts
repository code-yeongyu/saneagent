import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectToolCatalog } from "../../src/core/extensions/builtin/mcp/catalog.ts";
import { normalizeServer } from "../../src/core/extensions/builtin/mcp/config.ts";
import { executeMcpCatalogEntry } from "../../src/core/extensions/builtin/mcp/expose/register.ts";
import {
	buildMcpToolNames,
	collectAllPages,
	convertJsonSchemaToTypeBox,
	legacyToolSchemaProblem,
	type McpListPage,
	type McpToolNameEntry,
	mapMcpToolResult,
	prepareOutputSchemaRetry,
} from "../../src/core/extensions/builtin/mcp/expose/schema-compat.ts";
import { cleanupMrtrConnections, connect } from "./fixtures/mrtr-connection.ts";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "schema");

afterEach(cleanupMrtrConnections);

describe("mcp schema compatibility", () => {
	it("converts nasty JSON Schema to TypeBox-compatible JSON without losing supported keywords", () => {
		const source = readFixture("nasty-input.schema.json");
		const golden = readFixture("nasty-input.typebox.golden.json");

		const result = convertJsonSchemaToTypeBox(source);

		expect(result.warnings).toEqual([]);
		expect(JSON.parse(JSON.stringify(result.schema))).toEqual(golden);
		expect(JSON.stringify(result.schema)).not.toContain('"$schema"');
	});

	it("strips null-valued type keywords recursively", () => {
		const result = convertJsonSchemaToTypeBox({
			type: null,
			properties: {
				pattern: { type: null, description: "ast-grep pattern" },
				jsonNull: { type: "null" },
				maybeText: { type: ["string", "null"] },
				choice: {
					anyOf: [{ type: null, const: "all" }, { type: "string" }],
				},
			},
		});

		expect(result.warnings).toEqual([]);
		expect(JSON.parse(JSON.stringify(result.schema))).toEqual({
			properties: {
				pattern: { description: "ast-grep pattern" },
				jsonNull: { type: "null" },
				maybeText: { type: ["string", "null"] },
				choice: {
					anyOf: [{ const: "all" }, { type: "string" }],
				},
			},
		});
	});

	// D-41: local and recursive refs pass through with their $defs; external or dangling refs reject the tool.
	it("keeps a recursive local $ref and its $defs intact", () => {
		const result = convertJsonSchemaToTypeBox({
			type: "object",
			properties: { node: { $ref: "#/$defs/Node" }, limit: { type: "integer" } },
			$defs: {
				Node: { type: "object", properties: { children: { type: "array", items: { $ref: "#/$defs/Node" } } } },
			},
		});

		const schema = JSON.parse(JSON.stringify(result.schema)) as Record<string, Record<string, unknown>>;
		expect(Object.keys(schema.properties ?? {})).toEqual(["node", "limit"]);
		expect(schema.properties?.node).toEqual({ $ref: "#/$defs/Node" });
		expect(schema.$defs?.Node).toBeDefined();
	});

	it.each([
		["an external", "https://example.com/s.json"],
		["a dangling local", "#/$defs/Missing"],
	])("rejects a schema with %s $ref", (_label, ref) => {
		const schema = { type: "object", properties: { x: { $ref: ref } } };
		expect(() => convertJsonSchemaToTypeBox(schema)).toThrow(
			expect.objectContaining({ code: "MCP_SCHEMA_UNRESOLVED_REF" }),
		);
		expect(legacyToolSchemaProblem(schema)?.code).toBe("MCP_SCHEMA_UNRESOLVED_REF");
	});

	it("prepares outputSchema retry data by stripping top-level incompatible declarations", () => {
		const result = prepareOutputSchemaRetry({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			additionalProperties: false,
			properties: { ok: { type: "boolean" } },
		});

		expect(result.schema).toEqual({ type: "object", properties: { ok: { type: "boolean" } } });
		expect(result.warnings).toEqual([
			"Stripped top-level $schema from MCP outputSchema retry.",
			"Stripped top-level additionalProperties from MCP outputSchema retry.",
		]);
	});
});

describe("mcp content result mapping", () => {
	it("maps all supported MCP content blocks and structuredContent without dropping data", () => {
		const result = mapMcpToolResult({
			content: [
				{ type: "text", text: "hello" },
				{ type: "image", data: "aW1n", mimeType: "image/png" },
				{ type: "audio", data: "YXVkaW8=", mimeType: "audio/wav" },
				{ type: "resource", resource: { uri: "file:///tmp/a.txt", text: "A" } },
				{ type: "resource_link", uri: "https://example.test", name: "Example" },
			],
			structuredContent: { answer: 42 },
		});

		expect(result).toEqual({
			ok: true,
			content: [
				{ type: "text", text: "hello" },
				{ type: "image", data: "aW1n", mimeType: "image/png" },
				{ type: "audio", data: "YXVkaW8=", mimeType: "audio/wav" },
				{ type: "resource", resource: { uri: "file:///tmp/a.txt", text: "A" } },
				{ type: "resource_link", uri: "https://example.test", name: "Example" },
				{ type: "text", text: '{"answer":42}' },
			],
		});
	});

	// D-39: a conforming server mirrors structuredContent in a text block; the model must see it once.
	it("does not repeat structuredContent that a text block already carries", () => {
		expect(mapMcpToolResult({ content: [{ type: "text", text: '{"a":1}' }], structuredContent: { a: 1 } })).toEqual({
			ok: true,
			content: [{ type: "text", text: '{"a":1}' }],
		});
		expect(
			mapMcpToolResult({
				content: [{ type: "text", text: '{ "b": 2, "a": 1 }' }],
				structuredContent: { a: 1, b: 2 },
			}),
		).toEqual({ ok: true, content: [{ type: "text", text: '{ "b": 2, "a": 1 }' }] });
		expect(mapMcpToolResult({ content: [], structuredContent: { a: 1 } })).toEqual({
			ok: true,
			content: [{ type: "text", text: '{"a":1}' }],
		});
		// Unrelated text does not carry the structured data, so the model still receives it.
		expect(mapMcpToolResult({ content: [{ type: "text", text: "done" }], structuredContent: { a: 1 } })).toEqual({
			ok: true,
			content: [
				{ type: "text", text: "done" },
				{ type: "text", text: '{"a":1}' },
			],
		});
	});

	it("maps a modern-era result with mirrored structuredContent through the same mapper", async () => {
		const { connection, script } = await connect(
			[{ content: [{ type: "text", text: '{"a":1}' }], structuredContent: { a: 1 } }],
			false,
			false,
		);
		script.tools = [{ name: "fixture", inputSchema: true, outputSchema: { type: "object" } }];
		const [entry] = await collectToolCatalog("fixture", connection, normalizeServer({ command: "unused" }));
		if (!entry) throw new Error("Expected fixture");
		const result = await executeMcpCatalogEntry(entry, {}, undefined, undefined);
		expect(result.content).toEqual([{ type: "text", text: '{"a":1}' }]);
	});

	it("maps empty results to visible text and isError to typed bridge failure", () => {
		expect(mapMcpToolResult({ content: [] })).toEqual({
			ok: true,
			content: [{ type: "text", text: "(empty result)" }],
		});
		expect(mapMcpToolResult({ isError: true, content: [{ type: "text", text: "bad" }] })).toEqual({
			ok: false,
			error: {
				message: "bad",
				content: [{ type: "text", text: "bad" }],
			},
		});
	});
});

describe("mcp tool naming", () => {
	// D-42: provider APIs accept only [A-Za-z0-9_-]{1,64}; a name that fit stays byte-identical (stored grants,
	// history and directTools keep working), and a shortened one stays inside the provider rule.
	it("keeps every name provider-valid, unique and stable, and leaves names that fit unchanged", () => {
		const warn = vi.fn();
		const longServer = "s".repeat(40);
		const entries: McpToolNameEntry[] = [
			{ serverName: "server/name", toolName: "first tool" },
			{
				serverName: "very-long-server-name-with-many-segments-and-symbols",
				toolName: "very-long-tool-name-with-many-segments-and-symbols",
			},
			{ serverName: "alpha-beta", toolName: "same" },
			{ serverName: "alpha_beta", toolName: "same" },
			{ serverName: longServer, toolName: `${"t".repeat(20)}_alpha_${"u".repeat(18)}` },
			{ serverName: longServer, toolName: `${"t".repeat(20)}_omega_${"u".repeat(18)}` },
			{ serverName: "서버", toolName: "도구 검색" },
			{ serverName: "서버", toolName: "도구 찾기" },
			{ serverName: "alpha-beta", toolName: "x".repeat(47) },
			{ serverName: "alpha_beta", toolName: "x".repeat(47) },
		];
		expect(`mcp_${entries[4]?.serverName}_${entries[4]?.toolName}`).toHaveLength(90);
		expect(`mcp_${entries[8]?.serverName}_${entries[8]?.toolName}`).toHaveLength(62);

		const names = buildMcpToolNames(entries, warn);

		for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		expect(new Set(names).size).toBe(names.length);
		expect(buildMcpToolNames(entries)).toEqual(names);
		expect(names[0]).toBe("mcp_server_name_first_tool");
		expect(names[2]).toBe(`mcp_alpha-beta_same_${sha1Prefix("alpha-beta\0same")}`);
		expect(names[3]).toBe(`mcp_alpha_beta_same_${sha1Prefix("alpha_beta\0same")}`);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("MCP tool name collision after normalization"));
	});
});

function sha1Prefix(value: string): string {
	return createHash("sha1").update(value).digest("hex").slice(0, 4);
}

describe("mcp pagination", () => {
	// D-44: only a missing nextCursor ends a list; the empty string is a valid opaque cursor.
	it("follows an empty-string nextCursor", async () => {
		const calls: (string | undefined)[] = [];
		const result = await collectAllPages<number>((cursor: string | undefined) => {
			calls.push(cursor);
			return Promise.resolve(cursor === undefined ? { items: [1], nextCursor: "" } : { items: [2] });
		});

		expect(result.items).toEqual([1, 2]);
		expect(calls).toEqual([undefined, ""]);

		const looping: (string | undefined)[] = [];
		const stuck = await collectAllPages<number>((cursor: string | undefined) => {
			looping.push(cursor);
			return Promise.resolve({ items: [looping.length], nextCursor: "" });
		});
		expect(looping).toEqual([undefined, ""]);
		expect(stuck.items).toEqual([1, 2]);
		expect(stuck.warnings).toHaveLength(1);
	});

	it("collects all pages and stops on duplicate cursors", async () => {
		const calls: (string | undefined)[] = [];
		const pages: Record<string, McpListPage<number>> = {
			start: { items: [1], nextCursor: "a" },
			a: { items: [2], nextCursor: "a" },
		};

		const result = await collectAllPages<number>((cursor: string | undefined) => {
			calls.push(cursor);
			return Promise.resolve(pages[cursor ?? "start"]);
		});

		expect(result.items).toEqual([1, 2]);
		expect(calls).toEqual([undefined, "a"]);
		expect(result.warnings).toEqual(["Stopped MCP pagination after duplicate cursor 'a'."]);
	});

	it("stops at a 1000-page cap", async () => {
		const result = await collectAllPages<string>((cursor: string | undefined) =>
			Promise.resolve({ items: [cursor ?? "start"], nextCursor: String(Number(cursor ?? "0") + 1) }),
		);

		expect(result.items).toHaveLength(1000);
		expect(result.warnings).toEqual(["Stopped MCP pagination after 1000 pages."]);
	});
});

function readFixture(name: string): unknown {
	const parsed: unknown = JSON.parse(readFileSync(join(fixturesDir, name), "utf8"));
	return parsed;
}
