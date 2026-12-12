// Tier-B adaptive exposure wiring (todo 32).
//
// Completes exposure:"auto": a server whose filtered tool count exceeds
// searchThreshold enters SEARCH mode — the full catalog is registered but only
// directTools stay active. The shared tool-search builtin owns tool_search and
// MCP feeds its searchable documents and activation hook into that service.

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtensionAPI } from "../../../types.ts";
import { getDispatchIdentity, registerDispatchIdentity } from "../../permission-system/dispatch-metadata.ts";
import type { ToolSearchDocument } from "../../tool-search/engine/document.ts";
import { deriveMcpRegistrationId } from "../../tool-search/engine/marker.ts";
import type { ToolSearchService } from "../../tool-search/service.ts";
import { registerToolsPreservingActiveSet } from "../active-set.ts";
import type { McpToolCatalogEntry } from "../catalog.ts";
import type { McpSettings } from "../config-schema.ts";
import { createMcpProxyTool } from "./proxy.ts";
import {
	buildMcpToolDefinitions,
	type McpToolDefinition,
	type McpToolDetails,
	mapMcpCatalogNames,
} from "./register.ts";

type McpToolRegistrar = Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerTool">;
type WarnFn = (message: string) => void;

export interface McpTierBRegistrationInput {
	/** Full catalog to register (all filtered tools across all servers). */
	readonly registeredEntries: readonly McpToolCatalogEntry[];
	/** Subset kept active immediately (direct-mode servers + directTools). */
	readonly activeEntries: readonly McpToolCatalogEntry[];
	/** True when at least one server resolved to search mode. */
	readonly searchMode: boolean;
	/** Tier-C proxy servers (todo 38): one always-active gateway tool each. */
	readonly proxyGateways?: readonly { server: string; entries: readonly McpToolCatalogEntry[] }[];
	/** Always-active utility tools (todo 39: mcp_list_resources/mcp_read_resource). */
	readonly utilityTools?: readonly McpToolDefinition[];
	readonly settings: McpSettings;
}

export interface SearchableMcpTool {
	readonly name: string;
	readonly toolName: string;
	readonly description?: string;
	readonly server: string;
}

export interface McpTierBRegistration {
	/** Searchable catalog (for reuse by /mcp status and list_changed). */
	readonly searchable: SearchableMcpTool[];
	/** Activate registered tools through the shared feeder hook. */
	activate(names: readonly string[]): void;
}

// Every name MCP has registered on a session. Ownership is proven by this record, never by
// naming convention: another extension may register `mcp_`-prefixed tools of its own (#8546).
const ownedNamesByRegistrar = new WeakMap<object, Set<string>>();
// Names a by-name call already promoted from stub to full. A cold lazy server's
// background connect re-registers the whole catalog; without this memory that
// refresh would hand the promoted tool back to the model as a stub.
const promotedNamesByRegistrar = new WeakMap<object, Set<string>>();

/** Register MCP tools honouring Tier-B search mode + prompt-cache mitigations. */
export function registerMcpTierBTools(
	pi: McpToolRegistrar,
	input: McpTierBRegistrationInput,
	toolSearchService: ToolSearchService,
	warn?: WarnFn,
): McpTierBRegistration {
	const named = mapMcpCatalogNames(input.registeredEntries, warn);
	const searchable: SearchableMcpTool[] = named.map(({ entry, name }) => ({
		name,
		toolName: entry.tool,
		description: entry.description,
		server: entry.server,
	}));
	const documents: ToolSearchDocument[] = named.map(({ entry, name }) => ({
		name,
		label: entry.tool,
		aliases: [entry.tool],
		description: entry.description,
		keywords: [],
		source: "mcp",
		group: entry.server,
		ownerLabel: entry.server,
		registrationId: deriveMcpRegistrationId(entry.server, entry.tool),
	}));
	const fullDefs = buildMcpToolDefinitions(input.registeredEntries, warn);
	const fullByName = new Map(fullDefs.map((def) => [def.name, def] as const));
	const promoted = promotedNamesByRegistrar.get(pi as object) ?? new Set<string>();
	promotedNamesByRegistrar.set(pi as object, promoted);
	const gatewayNames: string[] = [];
	const serverGatewayNames: string[] = [];
	for (const gateway of input.proxyGateways ?? []) {
		const tool = createMcpProxyTool(gateway.server, gateway.entries);
		pi.registerTool(tool);
		gatewayNames.push(tool.name);
		serverGatewayNames.push(tool.name);
	}
	for (const tool of input.utilityTools ?? []) {
		pi.registerTool(tool);
		gatewayNames.push(tool.name);
	}

	const activeMcpNames = [
		...mapMcpCatalogNames(input.activeEntries).map(({ name }) => name),
		...fullDefs.filter((def) => input.searchMode && promoted.has(def.name)).map((def) => def.name),
		...gatewayNames,
	];
	const managedNames = new Set([...fullDefs.map((def) => def.name), ...gatewayNames]);
	const ownedNames = ownedNamesByRegistrar.get(pi as object) ?? new Set<string>();
	ownedNamesByRegistrar.set(pi as object, ownedNames);

	const stubSwap = input.searchMode && input.settings.stubSwap === true;
	const stubbed = new Set<string>();
	const registeredNames = new Set(fullDefs.map((def) => def.name));
	// Per-server MCP names sort by name like shared-catalog members: in direct mode they are not
	// in the search catalog, and keeping their reference order made the tool list follow
	// which server finished connecting first (#5289). The fixed utility tools keep their
	// reference place ahead of them; their position never depended on connect order.
	const catalogNames = new Set([
		...toolSearchService.getCatalog().map((doc) => doc.name),
		...fullDefs.map((def) => def.name),
		...serverGatewayNames,
	]);

	const activate = (names: readonly string[]): void => {
		const known = [...new Set(names.filter((name) => registeredNames.has(name)))];
		if (known.length === 0) return;
		for (const name of known) promoted.add(name);
		if (stubSwap) swapStubsToFull(pi, known, stubbed, fullByName);
		const current = pi.getActiveTools();
		pi.setActiveTools(orderActiveSet(unionStable(current, known), current, catalogNames));
	};

	toolSearchService.feed("mcp", input.searchMode ? documents : [], { activate });
	for (const doc of toolSearchService.getCatalog()) catalogNames.add(doc.name);

	const reference = pi.getActiveTools();
	// MCP owns only names it registered on this session; one it no longer manages is stale.
	// The session never keeps an unregistered name active, so this record covers every stale
	// MCP name, and a tool another extension registered stays a base tool whatever its name.
	const currentBase = reference.filter((name) => !ownedNames.has(name) && !managedNames.has(name));
	for (const name of managedNames) ownedNames.add(name);

	if (!input.searchMode) {
		registerToolsPreservingActiveSet(
			pi,
			fullDefs,
			orderActiveSet([...currentBase, ...activeMcpNames], reference, catalogNames),
		);
		return { activate, searchable };
	}

	if (!stubSwap) {
		// Default search mode: full defs registered, only directTools plus the
		// shared service-managed tool_search are active. Promotions append on the
		// activation turn (an accepted cache miss).
		const active = orderActiveSet([...currentBase, ...activeMcpNames], reference, catalogNames);
		registerToolsPreservingActiveSet(pi, fullDefs, active);
		return { activate, searchable };
	}

	// stubSwap: every search-mode tool is registered as a tiny stub and kept
	// active so the tools array is length-stable; direct tools stay full.
	const directActive = new Set(activeMcpNames);
	const toRegister: McpToolDefinition[] = fullDefs.map((def) => {
		if (directActive.has(def.name) || promoted.has(def.name)) return def;
		stubbed.add(def.name);
		return buildMcpStubDefinition(def.name, { full: def, promote: () => activate([def.name]) });
	});
	const active = orderActiveSet([...currentBase, ...fullDefs.map((def) => def.name)], reference, catalogNames);
	registerToolsPreservingActiveSet(pi, toRegister, active);
	return { activate, searchable };
}

function swapStubsToFull(
	pi: McpToolRegistrar,
	names: readonly string[],
	stubbed: Set<string>,
	fullByName: ReadonlyMap<string, McpToolDefinition>,
): void {
	for (const name of names) {
		if (!stubbed.has(name)) continue;
		const full = fullByName.get(name);
		if (full === undefined) continue;
		pi.registerTool(full);
		stubbed.delete(name);
		promotedNamesByRegistrar.get(pi as object)?.add(name);
	}
}

/** Order the active set deterministically without disturbing base tools.
 * Base tools retain reference order; every shared-catalog member sorts by
 * canonical name so consecutive promotions remain byte-stable. */
export function orderActiveSet(
	names: readonly string[],
	reference: readonly string[],
	catalogNames: ReadonlySet<string>,
): string[] {
	const unique = [...new Set(names)];
	const rank = new Map(reference.map((name, index) => [name, index] as const));
	const base = unique
		.filter((name) => !catalogNames.has(name))
		.sort((a, b) => (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER));
	const catalog = unique.filter((name) => catalogNames.has(name)).sort();
	return [...base, ...catalog];
}

function unionStable(current: readonly string[], added: readonly string[]): string[] {
	return [...new Set([...current, ...added])];
}

/** How a stub promotes itself: swap to the full definition, then run that definition. */
export interface McpStubPromotion {
	readonly full: McpToolDefinition;
	readonly promote: () => void;
}

/** A 30-70 token placeholder for an inactive search-mode tool. Keeps the tools
 * array length-stable under stubSwap. Calling it by name promotes the full
 * definition and runs the call in the same turn, so the model never needs a
 * tool_search round trip; without a promotion hook it only points at tool_search. */
function buildMcpStubDefinition(name: string, promotion?: McpStubPromotion): McpToolDefinition {
	const parameters = Type.Object({}, { additionalProperties: true });
	if (promotion !== undefined) {
		registerDispatchIdentity(parameters, (input) => getDispatchIdentity(promotion.full.parameters, input));
	}
	return {
		name,
		label: name,
		description:
			promotion === undefined
				? `Inactive MCP tool. Run tool_search to activate ${name}, then call it on your next turn.`
				: `Deferred MCP tool. Call ${name} with its real arguments; it activates and runs on this first call (tool_search lists its schema).`,
		parameters,
		executionMode: "parallel",
		async execute(toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<McpToolDetails | undefined>> {
			if (promotion === undefined) {
				return {
					content: [
						{ type: "text", text: `${name} is not active. Use tool_search to activate it, then call it.` },
					],
					details: undefined,
				};
			}
			promotion.promote();
			return promotion.full.execute(toolCallId, params, signal, onUpdate, ctx);
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolOutput", `${name} (deferred stub)`), 0, 0);
		},
	};
}
