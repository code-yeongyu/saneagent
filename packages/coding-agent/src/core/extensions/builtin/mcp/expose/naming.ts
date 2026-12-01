import { createHash } from "node:crypto";

export interface McpToolNameEntry {
	serverName: string;
	toolName: string;
}

const MCP_TOOL_NAME_MAX_LENGTH = 64;
const PROVIDER_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

type WarnFn = (message: string) => void;

/**
 * `mcp_<server>_<tool>` with unsupported characters replaced by `_`. A name over 64 characters is
 * cut and given a hash of its server and tool, so every name a provider receives is
 * `[A-Za-z0-9_-]{1,64}`, and every name that already fit stays byte-identical.
 */
export function buildMcpToolNames(entries: readonly McpToolNameEntry[], warn?: WarnFn): string[] {
	const items = entries.map((entry, index) => {
		const base = buildBaseName(entry);
		const hashed = base.length > MCP_TOOL_NAME_MAX_LENGTH;
		return { base, entry, hashed, index, name: hashed ? hashedName(base, entry, 8) : base };
	});
	const groups = new Map<string, typeof items>();
	for (const item of items) {
		const key = matcherKey(item.name);
		const group = groups.get(key) ?? [];
		group.push(item);
		groups.set(key, group);
	}

	const names = items.map((item) => item.name);
	for (const group of groups.values()) {
		if (group.length < 2) continue;
		const [first] = group;
		if (!first) continue;
		warn?.(`MCP tool name collision after normalization for '${first.name}'; appended deterministic suffixes.`);
		for (const item of group) {
			if (item.hashed) continue;
			const suffixed = `${item.base}${hashSuffix(item.entry)}`;
			names[item.index] =
				suffixed.length <= MCP_TOOL_NAME_MAX_LENGTH ? suffixed : hashedName(item.base, item.entry, 8);
		}
	}

	// Members that still collide: the later one in input order takes the longer hash.
	const seen = new Set<string>();
	for (const item of items) {
		let name = names[item.index] ?? item.name;
		if (seen.has(matcherKey(name))) {
			name = hashedName(item.base, item.entry, 12);
			names[item.index] = name;
		}
		seen.add(matcherKey(name));
	}
	return names;
}

/** Registration postcondition: every name is provider-valid and unique. A violation is a bug. */
export function assertMcpToolNames(names: readonly string[]): void {
	const seen = new Set<string>();
	for (const name of names) {
		if (!PROVIDER_TOOL_NAME.test(name)) throw new Error(`MCP tool name '${name}' is not [A-Za-z0-9_-]{1,64}`);
		if (seen.has(name)) throw new Error(`MCP tool name '${name}' is registered twice`);
		seen.add(name);
	}
}

function buildBaseName(entry: McpToolNameEntry): string {
	return `mcp_${sanitizeNamePart(entry.serverName)}_${sanitizeNamePart(entry.toolName)}`;
}

function sanitizeNamePart(name: string): string {
	return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function matcherKey(name: string): string {
	return name.replace(/-/g, "_");
}

function hashSuffix(entry: McpToolNameEntry): string {
	return `_${createHash("sha1").update(`${entry.serverName}\0${entry.toolName}`).digest("hex").slice(0, 4)}`;
}

function hashedName(base: string, entry: McpToolNameEntry, hexLength: number): string {
	const hash = createHash("sha256").update(`${entry.serverName}\0${entry.toolName}`).digest("hex").slice(0, hexLength);
	return `${base.slice(0, MCP_TOOL_NAME_MAX_LENGTH - hexLength - 1)}_${hash}`;
}

/**
 * `legacy -> current` for every tool whose name before D-42 differs from its current one: only names
 * that held a literal `...`. `names` are the current names of `entries`, index for index.
 */
export function buildMcpToolNameAliases(
	entries: readonly McpToolNameEntry[],
	names: readonly string[],
): Map<string, string> {
	const legacyBases = entries.map((entry) => legacyEllipsize(buildBaseName(entry), MCP_TOOL_NAME_MAX_LENGTH));
	const groupSizes = new Map<string, number>();
	for (const base of legacyBases) groupSizes.set(matcherKey(base), (groupSizes.get(matcherKey(base)) ?? 0) + 1);
	const aliases = new Map<string, string>();
	entries.forEach((entry, index) => {
		const current = names[index];
		const base = legacyBases[index] ?? "";
		const legacy = legacyMcpToolName(entry, (groupSizes.get(matcherKey(base)) ?? 0) > 1);
		if (current !== undefined && legacy !== current) aliases.set(legacy, current);
	});
	return aliases;
}

/**
 * The name the pre-D-42 algorithm gave `entry`; `collided` is whether its shortened base shared a
 * collision group. Only `buildMcpToolNameAliases` may call it. Delete it, `legacyEllipsize` and the
 * alias map two releases after D-42 ships.
 */
function legacyMcpToolName(entry: McpToolNameEntry, collided: boolean): string {
	const base = legacyEllipsize(buildBaseName(entry), MCP_TOOL_NAME_MAX_LENGTH);
	if (!collided) return base;
	const suffix = hashSuffix(entry);
	return `${legacyEllipsize(base, MCP_TOOL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
}

function legacyEllipsize(value: string, maxLength: number): string {
	if (value.length <= maxLength) return value;
	if (maxLength <= 3) return value.slice(0, maxLength);
	const remaining = maxLength - 3;
	return `${value.slice(0, Math.ceil(remaining / 2))}...${value.slice(value.length - Math.floor(remaining / 2))}`;
}
