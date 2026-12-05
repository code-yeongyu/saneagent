export type McpCliOptionKind = "flag" | "value" | "list";

export interface ParsedMcpCliArgs {
	readonly positionals: string[];
	/** Everything after `--`, passed through unparsed (a stdio server's own command and flags). */
	readonly rest: string[];
	readonly flags: ReadonlySet<string>;
	readonly values: ReadonlyMap<string, string>;
	readonly lists: ReadonlyMap<string, string[]>;
}

export class McpCliUsageError extends Error {}

const SHORT_ALIASES: Readonly<Record<string, string>> = { "-l": "local" };

export function parseMcpCliArgs(
	args: readonly string[],
	spec: Readonly<Record<string, McpCliOptionKind>>,
): ParsedMcpCliArgs {
	const positionals: string[] = [];
	const flags = new Set<string>();
	const values = new Map<string, string>();
	const lists = new Map<string, string[]>();
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] ?? "";
		if (arg === "--") return { positionals, rest: args.slice(index + 1), flags, values, lists };
		if (!arg.startsWith("-")) {
			positionals.push(arg);
			continue;
		}
		const [rawName, inline] = splitInlineValue(arg);
		const name = SHORT_ALIASES[rawName] ?? rawName.replace(/^--/, "");
		const kind = spec[name];
		if (kind === undefined || (!rawName.startsWith("--") && SHORT_ALIASES[rawName] === undefined)) {
			throw new McpCliUsageError(`Unknown option ${rawName}.`);
		}
		if (kind === "flag") {
			flags.add(name);
			continue;
		}
		const value = inline ?? args[++index];
		if (value === undefined) throw new McpCliUsageError(`--${name} needs a value.`);
		if (kind === "value") values.set(name, value);
		else lists.set(name, [...(lists.get(name) ?? []), value]);
	}
	return { positionals, rest: [], flags, values, lists };
}

function splitInlineValue(arg: string): [string, string | undefined] {
	const equals = arg.indexOf("=");
	return equals > 2 && arg.startsWith("--") ? [arg.slice(0, equals), arg.slice(equals + 1)] : [arg, undefined];
}

export function parseMcpCliPairs(
	option: string,
	pairs: readonly string[] | undefined,
): Record<string, string> | undefined {
	if (pairs === undefined) return undefined;
	const out: Record<string, string> = {};
	for (const pair of pairs) {
		const equals = pair.indexOf("=");
		if (equals <= 0) throw new McpCliUsageError(`--${option} expects KEY=VALUE.`);
		out[pair.slice(0, equals)] = pair.slice(equals + 1);
	}
	return out;
}
