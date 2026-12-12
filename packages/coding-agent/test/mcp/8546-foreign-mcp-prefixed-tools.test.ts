// #8546: an MCP registration rebuilds the active set. It may remove only names MCP itself
// registered on that session, never an active tool another extension registered under the
// `mcp_` prefix (an `mcp__vendor__*` bridge), whichever exposure mode is in effect.

import type { TSchema } from "typebox";
import { describe, expect, it } from "vitest";
import type { McpToolCatalogEntry } from "../../src/core/extensions/builtin/mcp/catalog.ts";
import { defaultSettings } from "../../src/core/extensions/builtin/mcp/config-schema.ts";
import { registerMcpTierBTools } from "../../src/core/extensions/builtin/mcp/expose/tier-b.ts";
import { ToolSearchService } from "../../src/core/extensions/builtin/tool-search/service.ts";
import type { ToolDefinition } from "../../src/core/extensions/types.ts";

function session(initialActive: readonly string[]) {
	const registered = new Set<string>(initialActive);
	let active = [...initialActive];
	const pi = {
		getActiveTools: () => [...active],
		// Like the session: unknown names are ignored.
		setActiveTools: (names: string[]) => {
			active = names.filter((name) => registered.has(name));
		},
		registerTool<TParams extends TSchema, TDetails, TState>(definition: ToolDefinition<TParams, TDetails, TState>) {
			registered.add(definition.name);
			if (!active.includes(definition.name)) active.push(definition.name);
		},
	};
	const toolSearchService = new ToolSearchService({
		getAllTools: () => [],
		getActiveTools: () => pi.getActiveTools(),
		setActiveTools: (names) => pi.setActiveTools([...names]),
	});
	return { pi, toolSearchService };
}

function entries(...tools: string[]): McpToolCatalogEntry[] {
	return tools.map((tool) => ({
		server: "fx",
		tool,
		schema: { type: "object" },
		requestTimeoutMs: 1_000,
		connection: {} as McpToolCatalogEntry["connection"],
	}));
}

function register(
	{ pi, toolSearchService }: ReturnType<typeof session>,
	catalog: McpToolCatalogEntry[],
	searchMode: boolean,
	stubSwap = false,
): void {
	registerMcpTierBTools(
		pi,
		{
			registeredEntries: catalog,
			activeEntries: searchMode ? [] : catalog,
			searchMode,
			settings: { ...defaultSettings, stubSwap },
		},
		toolSearchService,
	);
}

describe("#8546 MCP registration keeps other extensions' mcp_-prefixed tools active", () => {
	for (const [mode, searchMode, stubSwap] of [
		["direct", false, false],
		["search", true, false],
		["search + stubSwap", true, true],
	] as const) {
		it(`${mode}: a vendor tool survives startup, a server connect, and a refresh`, () => {
			const target = session(["read", "bash", "mcp__vendor__ping"]);
			register(target, entries("tool_1"), searchMode, stubSwap);
			register(target, entries("tool_1", "tool_2"), searchMode, stubSwap);
			register(target, entries("tool_1", "tool_2"), searchMode, stubSwap);
			expect(target.pi.getActiveTools()).toContain("mcp__vendor__ping");
			expect(target.pi.getActiveTools().slice(0, 3)).toEqual(["read", "bash", "mcp__vendor__ping"]);
		});
	}

	it("a name MCP registered stays MCP's: once it leaves the catalog, a later refresh drops it even if re-activated", () => {
		const target = session(["read"]);
		register(target, entries("tool_1", "old"), false);
		register(target, entries("tool_1"), false);
		expect(target.pi.getActiveTools()).not.toContain("mcp_fx_old");
		// Re-activated outside MCP (still registered in the session) two generations later.
		target.pi.setActiveTools([...target.pi.getActiveTools(), "mcp_fx_old"]);
		register(target, entries("tool_1"), false);
		expect(target.pi.getActiveTools()).toEqual(["read", "mcp_fx_tool_1"]);
	});
});
