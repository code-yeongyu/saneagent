import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "../../types.ts";
import { getToolSearchServiceForExtension } from "../tool-search/service.ts";
import { ANTIGRAVITY_ACP_PROVIDER_ID, BRIDGE_TOOL_PREFIX } from "./constants.ts";

const TOOL_SEARCH_INACTIVE_BANNER = "Nothing was activated; call one by name and it activates on that first call:";
const MAX_GROUP_SIBLINGS_PER_SEARCH = 32;

type SearchTool = Pick<
	ReturnType<ExtensionAPI["getAllTools"]>[number],
	"name" | "exposure" | "allowLazyActivation" | "searchGroup"
> & {
	readonly label?: string;
	readonly namespace?: { readonly name: string };
};

export type SearchToolCatalogEntry = {
	readonly name: string;
	readonly source: string;
	readonly group?: string;
};

type SearchToolHost = {
	getAllTools(): readonly SearchTool[];
	getToolSearchCatalog?(): readonly SearchToolCatalogEntry[];
};

export type ToolSearchBridgeOverlay = {
	readonly matched: readonly string[];
	readonly offered: ReadonlySet<string>;
	readonly newSiblings: readonly string[];
};

/**
 * Make matches visible to ACP without activating them in Senpi or mutating the
 * shared transcript. Bridge-specific `mcp_senpi-host_*` wording is returned as
 * an ACP-only overlay to apply when rendering outgoing ACP requests.
 */
export function collectToolSearchMatchesForAntigravity(
	pi: SearchToolHost,
	event: Pick<ToolResultEvent, "toolName" | "isError" | "details" | "content">,
	ctx: Pick<ExtensionContext, "model">,
	discovered: Set<string>,
): ToolSearchBridgeOverlay | undefined {
	if (event.toolName !== "tool_search" || event.isError || ctx.model?.provider !== ANTIGRAVITY_ACP_PROVIDER_ID) {
		return undefined;
	}
	if (!isRecord(event.details) || !Array.isArray(event.details.matched)) return undefined;
	const matched = event.details.matched.filter((name): name is string => typeof name === "string" && name.length > 0);
	if (matched.length === 0) return undefined;

	const eligibleTools = pi.getAllTools().filter(isBridgeDiscoverable);
	const eligible = new Set(eligibleTools.map((tool) => tool.name));
	const offered = new Set(matched.filter((name) => eligible.has(name)));
	for (const name of offered) discovered.add(name);

	const catalogGroupByName = resolveCatalogGroupByName(pi);
	const matchedGroups = new Set<string>();
	for (const tool of eligibleTools) {
		if (!offered.has(tool.name)) continue;
		for (const key of toolGroupKeys(tool, catalogGroupByName)) matchedGroups.add(key);
	}
	const newSiblings: string[] = [];
	if (matchedGroups.size > 0) {
		for (const tool of eligibleTools) {
			if (offered.has(tool.name)) continue;
			if (!toolGroupKeys(tool, catalogGroupByName).some((key) => matchedGroups.has(key))) continue;
			const wasKnown = discovered.has(tool.name);
			discovered.add(tool.name);
			if (!wasKnown) newSiblings.push(tool.name);
			if (newSiblings.length >= MAX_GROUP_SIBLINGS_PER_SEARCH) break;
		}
	}

	return { matched, offered, newSiblings };
}

/**
 * Apply bridge-specific `mcp_senpi-host_*` names and sibling hints strictly to
 * outgoing ACP payloads without modifying the shared transcript.
 */
export function formatToolSearchContentForBridge(
	content: readonly (TextContent | ImageContent)[],
	overlay: ToolSearchBridgeOverlay,
): (TextContent | ImageContent)[] {
	return content.map((block) => {
		if (block.type !== "text") return block;
		const lines: string[] = [];
		let omitParameters = false;
		for (const line of block.text.split("\n")) {
			const name = /^- (\S+) (?:—|-)\s/.exec(line)?.[1];
			if (name !== undefined && overlay.matched.includes(name)) {
				omitParameters = !overlay.offered.has(name);
				if (!omitParameters) lines.push(`- ${BRIDGE_TOOL_PREFIX}${line.slice(2)}`);
			} else if (!omitParameters || !line.startsWith("  parameters: ")) {
				omitParameters = false;
				lines.push(
					line.replace(
						TOOL_SEARCH_INACTIVE_BANNER,
						overlay.offered.size === 0
							? "None of these matches is available through the senpi-host MCP bridge."
							: "Call the tools listed below through the senpi-host MCP bridge using the exact names shown:",
					),
				);
			}
		}
		if (overlay.newSiblings.length > 0) {
			lines.push(
				"",
				`Also ready on the senpi-host MCP bridge from the same group (no extra tool_search needed): ${overlay.newSiblings.map((name) => `${BRIDGE_TOOL_PREFIX}${name}`).join(", ")}`,
			);
		}
		return { ...block, text: lines.join("\n") };
	});
}

function resolveCatalogGroupByName(pi: SearchToolHost): ReadonlyMap<string, string> {
	const groups = new Map<string, string>();
	let entries: readonly SearchToolCatalogEntry[] | undefined;
	if (typeof pi.getToolSearchCatalog === "function") {
		entries = pi.getToolSearchCatalog();
	} else {
		try {
			entries = getToolSearchServiceForExtension(pi)?.getCatalog();
		} catch {
			entries = undefined;
		}
	}
	if (entries === undefined) return groups;
	for (const entry of entries) {
		if (typeof entry.group === "string" && entry.group.length > 0) {
			groups.set(entry.name, `${entry.source}:${entry.group}`);
		}
	}
	return groups;
}

function toolGroupKeys(tool: SearchTool, catalogGroupByName: ReadonlyMap<string, string>): string[] {
	const catalogGroup = catalogGroupByName.get(tool.name);
	if (catalogGroup !== undefined) return [`catalog:${catalogGroup}`];

	const keys: string[] = [];
	if (typeof tool.searchGroup === "string" && tool.searchGroup.length > 0) {
		keys.push(`group:${tool.searchGroup}`);
	}
	if (typeof tool.namespace?.name === "string" && tool.namespace.name.length > 0) {
		keys.push(`namespace:${tool.namespace.name}`);
	}
	if (tool.name.startsWith("mcp_") && typeof tool.label === "string") {
		const slash = tool.label.indexOf("/");
		if (slash > 0) {
			const server = tool.label.slice(0, slash);
			const sanitized = server.replace(/[^a-zA-Z0-9_-]/g, "_");
			if (tool.name.startsWith(`mcp_${sanitized}_`)) {
				keys.push(`mcp:${server}`);
			}
		}
	}
	return keys;
}

export function isBridgeDiscoverable(tool: SearchTool): boolean {
	return tool.allowLazyActivation && (tool.exposure === "direct" || tool.exposure === "search");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
