import type { ExtensionAPI, ExtensionContext, ToolResultEvent, ToolResultEventResult } from "../../types.ts";
import { ANTIGRAVITY_ACP_PROVIDER_ID, BRIDGE_TOOL_PREFIX } from "./constants.ts";

const TOOL_SEARCH_INACTIVE_BANNER = "Nothing was activated; call one by name and it activates on that first call:";
const MAX_GROUP_SIBLINGS_PER_SEARCH = 32;

type SearchTool = Pick<
	ReturnType<ExtensionAPI["getAllTools"]>[number],
	"name" | "exposure" | "allowLazyActivation" | "searchGroup"
>;
type SearchToolHost = { getAllTools(): readonly SearchTool[] };

/**
 * Make matches visible to ACP without activating them in Senpi. The actual
 * assistant call must go through Senpi's lazy activator; the owning MCP catalog
 * records that promotion and retains it when a cold connection refreshes.
 */
export function collectToolSearchMatchesForAntigravity(
	pi: SearchToolHost,
	event: Pick<ToolResultEvent, "toolName" | "isError" | "details" | "content">,
	ctx: Pick<ExtensionContext, "model">,
	discovered: Set<string>,
): ToolResultEventResult | undefined {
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

	const matchedGroups = new Set<string>();
	for (const tool of eligibleTools) {
		if (!offered.has(tool.name)) continue;
		for (const key of toolGroupKeys(tool)) matchedGroups.add(key);
	}
	const newSiblings: string[] = [];
	if (matchedGroups.size > 0) {
		for (const tool of eligibleTools) {
			if (offered.has(tool.name)) continue;
			if (!toolGroupKeys(tool).some((key) => matchedGroups.has(key))) continue;
			const wasKnown = discovered.has(tool.name);
			discovered.add(tool.name);
			if (!wasKnown) newSiblings.push(tool.name);
			if (newSiblings.length >= MAX_GROUP_SIBLINGS_PER_SEARCH) break;
		}
	}

	const content = event.content.map((block) => {
		if (block.type !== "text") return block;
		const lines: string[] = [];
		let omitParameters = false;
		for (const line of block.text.split("\n")) {
			const name = /^- (\S+) (?:—|-)\s/.exec(line)?.[1];
			if (name !== undefined && matched.includes(name)) {
				omitParameters = !offered.has(name);
				if (!omitParameters) lines.push(`- ${BRIDGE_TOOL_PREFIX}${line.slice(2)}`);
			} else if (!omitParameters || !line.startsWith("  parameters: ")) {
				omitParameters = false;
				lines.push(
					line.replace(
						TOOL_SEARCH_INACTIVE_BANNER,
						offered.size === 0
							? "None of these matches is available through the senpi-host MCP bridge."
							: "Call the tools listed below through the senpi-host MCP bridge using the exact names shown:",
					),
				);
			}
		}
		if (newSiblings.length > 0) {
			lines.push(
				"",
				`Also ready on the senpi-host MCP bridge from the same group (no extra tool_search needed): ${newSiblings.map((name) => `${BRIDGE_TOOL_PREFIX}${name}`).join(", ")}`,
			);
		}
		return { ...block, text: lines.join("\n") };
	});
	return { content };
}

function toolGroupKeys(tool: SearchTool): string[] {
	const keys: string[] = [];
	if (typeof tool.searchGroup === "string" && tool.searchGroup.length > 0) {
		keys.push(`group:${tool.searchGroup}`);
	}
	if (tool.name.startsWith("mcp_")) {
		const match = /^mcp_([^_]+)_/.exec(tool.name);
		if (match?.[1]) keys.push(`mcp:${match[1]}`);
	}
	return keys;
}

export function isBridgeDiscoverable(tool: SearchTool): boolean {
	return tool.allowLazyActivation && (tool.exposure === "direct" || tool.exposure === "search");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
