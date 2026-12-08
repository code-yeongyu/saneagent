/**
 * Operating prefix for every Cursor-routed model.
 *
 * Cursor's server drives a fixed set of native tools (read, ls, grep, write,
 * delete, shell, the todo list) over the exec channel, and the client answers
 * those calls with its own tools of the same job. Every other client tool is
 * advertised as an MCP tool. Any model served there, whether Composer or a
 * resold Claude/GPT/Kimi model, therefore sees tool names that differ from the
 * ones the host prompt names, and without a map it calls names from Cursor's
 * own harness or names this client does not expose (senpi#3624). The tool map
 * is built per request from the tools actually advertised, so it can never name
 * a tool the session lacks.
 */
const CURSOR_CLIENT_INTRO = "You are running in this client, not in Cursor.";
const CURSOR_FOREIGN_TOOLS_RULE = "Tool names from other harnesses are unavailable here.";

/** Host tool name -> the Cursor-native tool that serves it through the exec bridge. */
const CURSOR_NATIVE_STAND_INS: ReadonlyMap<string, string> = new Map([
	["read", "read"],
	["ls", "ls"],
	["grep", "grep"],
	["write", "write"],
	["delete", "delete"],
	["bash", "shell"],
	["todo", "todo list"],
]);

/**
 * Local tools Cursor already drives natively over the exec channel, so
 * advertising them again as MCP tools would give the model two ways to call
 * the same thing.
 */
export const CURSOR_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set(CURSOR_NATIVE_STAND_INS.keys());

/** MCP server identifier every forwarded host tool is published under. */
export const CURSOR_MCP_PROVIDER_IDENTIFIER = "pi-agent";

/** The tool map for one request: native stand-ins first, then the forwarded MCP tools by exact name. */
export function buildCursorToolMapPrompt(toolNames: readonly string[]): string {
	const nativeLines = toolNames.flatMap((name) => {
		const nativeName = CURSOR_NATIVE_STAND_INS.get(name);
		return nativeName === undefined ? [] : [`- ${name} -> your built-in ${nativeName} tool`];
	});
	const mcpNames = toolNames.filter((name) => !CURSOR_NATIVE_TOOL_NAMES.has(name));
	const sections = [`${CURSOR_CLIENT_INTRO} ${CURSOR_FOREIGN_TOOLS_RULE} Call only the tools named below.`];
	if (nativeLines.length > 0) {
		sections.push(
			`Your built-in tools serve this client's tools of the same job. When an instruction names the tool on the left, call the built-in tool on the right:\n${nativeLines.join("\n")}`,
		);
	}
	if (mcpNames.length > 0) {
		sections.push(
			`This client's other tools are MCP tools from the "${CURSOR_MCP_PROVIDER_IDENTIFIER}" server. Call them by these exact names: ${mcpNames.join(", ")}.`,
		);
	}
	return sections.join("\n\n");
}

/**
 * The system blob that leads a Cursor request, or `undefined` when there is
 * nothing to add. Composer keeps its operating rules after the tool map; with
 * no advertised tools it falls back to its static tool line.
 */
export function buildCursorOperatingPrefix(
	modelId: string | undefined,
	toolNames: readonly string[],
): string | undefined {
	const composer = modelId !== undefined && isCursorComposerModel(modelId);
	if (toolNames.length === 0) return composer ? CURSOR_COMPOSER_PROMPT : undefined;
	const toolMap = buildCursorToolMapPrompt(toolNames);
	return composer ? `${toolMap}\n\n${CURSOR_COMPOSER_OPERATING_RULES}` : toolMap;
}

/**
 * Cursor Composer operating rules.
 *
 * Composer 2 and 2.5 are Cursor's continued pretraining plus large-scale
 * agentic RL on top of Moonshot's Kimi K2.5 checkpoint, and Cursor trains them
 * inside essentially the same agent harness it serves them from
 * (arXiv:2603.24477; cursor.com/blog/composer-2-5). The policy is therefore
 * shaped around Cursor's own tool surface, and Cursor reports that a model
 * given an unfamiliar tool or edit format still works but spends more reasoning
 * tokens and makes more mistakes.
 *
 * Driving Composer through this client is exactly that off-distribution case,
 * so the prefix supplies only what the host prompt cannot know: which tools
 * this wire surface actually exposes, and the operating rules for the habits
 * Cursor documents as trained-in. Everything the host prompt already covers
 * (verification depth, output style, commit policy) is deliberately absent:
 * K2-family models follow instructions strictly enough that restating an
 * existing rule buys nothing and dilutes the rules that are new.
 *
 * The wording is positive and procedural rather than a stack of prohibitions.
 * A prohibition invites this family to spend reasoning deciding whether the
 * current case is the prohibited one, while a named tool and a terminal
 * condition install the behavior directly.
 */
const CURSOR_COMPOSER_OPERATING_RULES = `Reach for repository files through the native tools: read for file contents, ls for directory entries, grep for content and filename search, write to create or modify, delete to remove, diagnostics for a file's current errors. These carry line anchors and result metadata that shell output does not.

Keep shell for terminal work: tests, builds, package scripts, git, and process control. Put only the command in the command string.

Tool arguments are the schema object the tool declares. Keep explanation and markdown in your message text, where it belongs.

Read a file before you edit it, and read it again after any write before relying on its contents. Copy line anchors from the most recent tool output rather than computing or adjusting them; when an anchor is rejected, re-read and use the anchors that come back.

Run independent searches and reads together in one batch. Keep dependent steps in sequence, and let a step that needs the previous result wait for it.

A task is finished when the requested behavior is in place and you have watched it work: the relevant test, build, or command run, and its output read. Until you have that, keep going. If something remains unproven or broken, say which part and why.

When asked a question, answer it from the code and stop there. Edit when a change was requested or when a fix is confirmed.`;

export const CURSOR_COMPOSER_PROMPT = `${CURSOR_CLIENT_INTRO} Your tools on this surface are read, ls, grep, write, delete, diagnostics, and shell. ${CURSOR_FOREIGN_TOOLS_RULE}

${CURSOR_COMPOSER_OPERATING_RULES}`;

/**
 * Composer ids on this provider, e.g. `composer-2.5`, `composer-2.6-thinking-max`,
 * `composer-2.6-lite-medium-fast`. The match is name-based and version-agnostic
 * because the trained-in harness habits belong to the family rather than to any
 * one release, and Cursor serves ids ahead of its public docs.
 *
 * Cursor also resells first-party Kimi models (`kimi-k2.7-code`, `kimi-k3-*`).
 * Those are ordinary hosted models rather than Cursor-harness-trained policies,
 * so keying on the Composer name keeps them out.
 */
const COMPOSER_MODEL_ID_PATTERN = /(?:^|[/:._-])composer(?:[/:._-]|\d|$)/i;

export function isCursorComposerModel(modelId: string): boolean {
	return COMPOSER_MODEL_ID_PATTERN.test(modelId);
}
