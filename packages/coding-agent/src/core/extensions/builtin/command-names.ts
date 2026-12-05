/**
 * Every slash command the builtin extensions register, so an extension can avoid shadowing one without walking the
 * engine's files. MCP prompt commands are excluded: their names come from the configured servers.
 * `test/builtin-extension-command-names.test.ts` runs every builtin factory and fails when this list drifts.
 */
export const BUILTIN_EXTENSION_COMMAND_NAMES: readonly string[] = [
	"account",
	"answer",
	"btw",
	"claude-account",
	"cursor-account",
	"diff",
	"efforts",
	"fallback",
	"fast",
	"files",
	"goal",
	"gpt-account",
	"handoff",
	"help",
	"history",
	"hooks",
	"ir",
	"keybindings",
	"lookat",
	"loop",
	"mcp",
	"nested-agents",
	"reasoning",
	"reload-rules",
	"rules",
	"stop",
	"todo",
	"ttsr",
	"tui",
	"websearch",
];
