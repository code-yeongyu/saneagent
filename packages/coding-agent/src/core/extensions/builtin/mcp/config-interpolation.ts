import { isConfigReference } from "@earendil-works/pi-ai/utils/config-reference";
import { warnMissingConfigEnvironment, warnOpaqueConfigEnvironment } from "../../../config-reference-env.ts";
import { McpConfigValidationError } from "./config-error.ts";

/** A reference is one opaque leaf, including its literal concat parts and path. */
export function interpolateValue(value: unknown, path: string, env: Record<string, string | undefined>): unknown {
	if (typeof value === "string") return interpolateString(value, path, env);
	if (isConfigReference(value)) return value;
	if (Array.isArray(value)) return value.map((item, index) => interpolateValue(item, `${path}.${index}`, env));
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) out[key] = interpolateValue(item, `${path}.${key}`, env);
		return out;
	}
	return value;
}

// pi runs a whole `!command` value of an env variable or header; senpi never runs one, and sending it as literal text
// (an Authorization header holding a command line) would fail silently. Everywhere else `!` and `$(` are plain text.
const COMMAND_VALUE_PATH = /^mcp\.(?:mcpServers\.[^.]+\.)?(env|headers)\.[^.]+$/;

function interpolateString(value: string, path: string, env: Record<string, string | undefined>): string {
	if (COMMAND_VALUE_PATH.test(path) && value.trimStart().startsWith("!")) {
		const displayPath = path.replace(/^mcp\./, "");
		throw new McpConfigValidationError(
			`${displayPath}: a value starting with "!" would run a command, which senpi never does; use \${VAR}, {"$env": "VAR"} or {"$file": "path"}.`,
		);
	}
	return value.replace(
		/\$\{([A-Za-z_][A-Za-z0-9_]*)(:-([^}]*))?\}/g,
		(_match, name: string, _fallback: string, fallbackValue: string | undefined) => {
			warnOpaqueConfigEnvironment(name, env[name]);
			if (env[name] === undefined && fallbackValue === undefined) warnMissingConfigEnvironment(name);
			return env[name] ?? fallbackValue ?? "";
		},
	);
}
