import type { JsonObject, Tool } from "@earendil-works/pi-ai";

// The agent hands tool calls to the host through these lines of its reply. An MCP bridge was
// tried first (session/new mcpServers): the agent discovers the server but never publishes its
// tools to the model in ACP sessions, so the decision protocol rides on the reply text instead.
// An explicit call may follow prose; retain incomplete JSON for a precise correction.
const TOOL_CALL_CANDIDATE = /TOOL_CALL(?:[ \t]+([^\s{]+))?[ \t]*(\{.*)$/;
const NAME_FIELDS = ["type", "name", "tool"] as const;
// The shape of a line that dropped the TOOL_CALL prefix: a declared tool's name and JSON
// arguments and nothing else (`read {"path":"calc.py"}`).
const BARE_CALL = /^([a-z_][a-z0-9_]*)[ \t]+(\{.*\})[ \t]*$/;
// Argument aliases models reach for after the reply text names a file: the host tools take
// `path`, the models sometimes write `file_path`/`filename`.
const ARGUMENT_ALIASES: Record<string, Record<string, string>> = {
	edit: { file_path: "path", filename: "path" },
	read: { file_path: "path", filename: "path", file: "path" },
	write: { file_path: "path", filename: "path" },
};

/** One tool call parsed from a reply, shaped for the host's assistant message. */
export interface ParsedToolCall {
	readonly id: string;
	readonly name: string;
	readonly arguments: JsonObject;
}

/** The arguments of one call line; undefined when they are not a JSON object. */
function parseArguments(rawArguments: string): JsonObject | undefined {
	try {
		const parsed: unknown = JSON.parse(rawArguments);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as JsonObject)
			: undefined;
	} catch {
		// A malformed line yields no call: the reply then counts as a wasted turn and is corrected.
		return undefined;
	}
}

/**
 * The host exposes no `bash` tool: shell work is an `eval` cell calling `tool.bash`. Models
 * reach for `bash` by name, so a declared `eval` tool receives that call shape instead.
 */
function adaptToolCall(
	name: string,
	args: JsonObject,
	toolNames: ReadonlySet<string>,
): { name: string; args: JsonObject } | undefined {
	if (toolNames.has(name)) return { name, args };
	if (name !== "bash" || !toolNames.has("eval")) return undefined;
	const command = args.command ?? args.cmd;
	if (typeof command !== "string") return undefined;
	return {
		name: "eval",
		args: {
			language: "js",
			summary: "Run a shell command",
			code: `const r = await tool.bash({ command: ${JSON.stringify(command)} });\nprint(r.text);`,
		},
	};
}

/** Argument aliases and the bash-to-eval rewrite applied to a named call; undefined when the host has no such tool. */
function adaptCall(name: string, args: JsonObject, toolNames: ReadonlySet<string>): ParsedToolCall | undefined {
	for (const [wrong, right] of Object.entries(ARGUMENT_ALIASES[name] ?? {})) {
		if (wrong in args && !(right in args)) {
			args[right] = args[wrong];
			delete args[wrong];
		}
	}
	const adapted = adaptToolCall(name, args, toolNames);
	if (adapted === undefined) return undefined;
	return { id: "", name: adapted.name, arguments: adapted.args };
}

/**
 * Every tool call a reply hands the host, in order, as the declared `tools` name them. A line
 * is a call when it is a `TOOL_CALL <name> <json>` line (also right after a sentence end), the
 * bare `<name> <json>` form for a declared tool, or a nameless `TOOL_CALL <json>` whose
 * `type`/`name`/`tool` field names a declared tool. A call for a tool the host does not have,
 * or with arguments that are not a JSON object, yields nothing: the reply then spent the turn
 * without work, which {@link isWastedReply} recognizes.
 */
export function parseToolReply(
	text: string,
	tools: readonly Tool[],
	maskArguments?: (args: JsonObject) => JsonObject,
): { calls: ParsedToolCall[]; text: string; malformed: boolean } {
	const toolNames = new Set(tools.map((tool) => tool.name));
	const calls: ParsedToolCall[] = [];
	const prose: string[] = [];
	const idPrefix = "call-" + crypto.randomUUID().slice(0, 8);
	let malformed = false;
	for (const line of text.split("\n")) {
		const explicit = TOOL_CALL_CANDIDATE.exec(line);
		const candidate = explicit ?? BARE_CALL.exec(line.trim());
		if (candidate === null || (explicit === null && !toolNames.has(candidate[1]))) {
			prose.push(line);
			continue;
		}
		const args = parseArguments(candidate[2]);
		if (args === undefined) {
			malformed ||= explicit !== null;
			prose.push(line);
			continue;
		}
		let call: ParsedToolCall | undefined;
		if (candidate[1] !== undefined) call = adaptCall(candidate[1], maskArguments?.(args) ?? args, toolNames);
		else {
			for (const field of NAME_FIELDS) {
				const name = args[field];
				if (typeof name !== "string") continue;
				const rest = { ...args };
				delete rest[field];
				call = adaptCall(name, maskArguments?.(rest) ?? rest, toolNames);
				if (call !== undefined) break;
			}
		}
		if (call === undefined) prose.push(line);
		else {
			calls.push({ ...call, id: idPrefix + "-" + String(calls.length + 1) });
			if (explicit !== null) prose.push(line.slice(0, explicit.index));
		}
	}
	return {
		calls,
		text: prose
			.filter((line) => line.trim().length > 0)
			.join("\n")
			.trim(),
		malformed,
	};
}

export function parseToolCalls(text: string, tools: readonly Tool[]): ParsedToolCall[] {
	return parseToolReply(text, tools).calls;
}

/** Syntax errors are independent of which tools are active. */
export function hasMalformedToolCall(text: string): boolean {
	return parseToolReply(text, []).malformed;
}

// The agent's exact denial strings and the models' paraphrases of them: a reply matching this
// after a turn with no parsed call means the agent spent the turn probing its disabled built-in
// tools instead of the protocol.
const DENIAL_NARRATION =
	/tool_denied|tool execution denied|denied by (the )?(session'?s )?(approval )?policy|approval policy denied|permission denial|\b(?:is|are) (?:also )?denied\b/i;
// A reply that is nothing but the routing line the lane's example teaches ("I read this as ...")
// or an announcement of work ("I'll locate ...") that never arrives.
// Evaluated only on replies with no parsed call: such a line is the normal opener of a reply
// that does carry TOOL_CALL lines.
const ANNOUNCEMENT_ONLY =
	/^(?:I read this as\b|I(?:'ll| wi?ll|’ll) (?:locate|find|read|run|check|look|fix|inspect|open|do|need|have|star?t|confirm|verify|examine|review|identify|gather|lis?t|che?ck)\b|First,? I\b|The (?:bug|fix|answer|next step)\b[^.]*\. (?:I|Let|Fixing|Running|Renaming)\b)/i;
const EXPLANATION_LEAD = /^Let me (?:explain|clarify|illustrate|elaborate|be clear)\s*[:,—]\s*/i;
const PROMISED_ACTION = /^(?:Let me\b|(?:Then,?\s+)?I(?:['’]ll| will| am going to|['’]m going to)\b)/i;

/** An announcement can span several sentences; a substantive clause after the lead-in settles it. */
function isLetMeAnnouncement(reply: string): boolean {
	if (!/^Let me\b/i.test(reply)) return false;
	return reply.split(/[.!?…]+(?=\s|$)|\n+/).every((sentence) => {
		const clause = sentence.trim().replace(EXPLANATION_LEAD, "");
		return clause.length === 0 || PROMISED_ACTION.test(clause);
	});
}
// Any reply that says TOOL_CALL but produced no parsed call spent the turn without work (a name
// the host does not have, or arguments that are not JSON).
const SAYS_TOOL_CALL = /TOOL_CALL/;
// A first-turn reply that restates the task and then only announces the next action ("I found
// the task: rename ... I'll locate all occurrences first.") carries no tool call either.
const TASK_RESTATE_WITH_ANNOUNCEMENT =
	/^[^\n]*\b(?:task|goal|objective)\b[^\n]*[.:—-]\s*I(?:'ll| wi?ll|’ll| will| am going to| need to|'m going to)\b[^\n]*$/i;
// A mid-turn reply after tool results that only announces the next action ("... — I'll read
// client.py directly") instead of issuing it.
const CONTINUED_TURN_ONLY =
	/^(?:[^\n]{0,160}[.—:]\s*)?(?:I(?:'ll| wi?ll|’ll| will now| am now|'m going to| need| want| have to| should)\b|(?:Applying|Reading|Renaming|Fixing|Running|Editing|Retrying|Verifying|Following|Checking|Looking|Opening|Searching|Inspecting|Tracing|Listing|Locating|Finding)\b)[^\n]*$/i;
// A reply carrying an answer or a completion word is a finished turn even when it also reads
// like an announcement ("The value is 4500 ms. I need nothing else.").
const FINISHED_REPLY =
	/\b(?:pass(?:es|ed)?|DONE|complete[ds]?|finished|works|no (?:occurrences|matches) remain|answer(?:ing)? with)\b|\b\d{3,}\b/i;

/** What the reply classifier needs to know about the turn a reply ends. */
export interface WastedReplyContext {
	/** The tools the host declared for this request; with none, every reply is the answer. */
	readonly tools: readonly Tool[];
	/** Role of the last non-system message; `toolResult` means the turn continues from tool results. */
	readonly lastRole: string;
	/** Tool calls the agent itself attempted this turn, all refused: the turn went to its disabled built-ins. */
	readonly agentToolCalls: number;
}

/**
 * True when a reply produced no call the host can act on and is not a final answer either: an
 * empty reply, a narration of the agent's denied built-ins, an announcement of work never done,
 * or TOOL_CALL text that would not parse. Such a turn is corrected; a reply that carries a
 * parsed call is never wasted, whatever else it says.
 */
export function isWastedReply(reply: string, context: WastedReplyContext): boolean {
	if (context.tools.length === 0 || parseToolCalls(reply, context.tools).length > 0) return false;
	const trimmed = reply.trim();
	return (
		// An empty reply is a lost turn on first turns and after tool results alike.
		trimmed.length === 0 ||
		// The agent reached for its disabled built-ins instead of writing TOOL_CALL lines; its
		// narration of that is not a final answer unless the reply still carries one.
		(context.agentToolCalls > 0 && !FINISHED_REPLY.test(reply)) ||
		DENIAL_NARRATION.test(reply) ||
		ANNOUNCEMENT_ONLY.test(trimmed) ||
		isLetMeAnnouncement(trimmed) ||
		SAYS_TOOL_CALL.test(reply) ||
		(TASK_RESTATE_WITH_ANNOUNCEMENT.test(trimmed) && !FINISHED_REPLY.test(reply)) ||
		(context.lastRole === "toolResult" && CONTINUED_TURN_ONLY.test(trimmed) && !FINISHED_REPLY.test(reply))
	);
}

/** Sent first when the wasted reply was empty. */
export const EMPTY_REPLY_CORRECTION =
	"\n\nYour previous reply was empty, so the host could do nothing. Continue the task from the tool results above: write TOOL_CALL lines for the next actions, or give the final answer if the task is complete.";

/** The generic corrections after a wasted reply, each blunter than the last. */
export const TOOL_PROTOCOL_CORRECTIONS: readonly string[] = [
	"\n\nYour previous reply contained no TOOL_CALL line, so the host could do nothing. Reply again now: write only TOOL_CALL lines, one per action, exactly as shown in <tools>. Nothing else.",
	'\n\nStill no TOOL_CALL line: the host cannot act on prose or on your built-in tools. Your next reply must begin with a TOOL_CALL line and contain nothing else. For example, to see a directory: TOOL_CALL bash {"command":"ls -la"}.',
	"\n\nYour next reply must be exactly one TOOL_CALL line and nothing else, in this form: TOOL_CALL <name from <tools>> <single-line JSON arguments>",
	"\n\nYou have replied without a usable TOOL_CALL line again. Output exactly one line in this form and nothing else: TOOL_CALL <name from <tools>> <single-line JSON arguments>",
];

/** Used in place of the first protocol correction when the reply did carry a TOOL_CALL line whose arguments were not a JSON object. */
export const MALFORMED_ARGUMENTS_CORRECTION =
	'\n\nYour last reply had a TOOL_CALL line whose arguments were not valid JSON, so the host could not run it. Write the arguments as one valid JSON object: escape inner double quotes (\\") or use single quotes inside shell commands. Reply again now with the TOOL_CALL line only.';

/**
 * The first correction after a wasted reply names the defect the reply actually had: empty,
 * malformed arguments, or no call at all.
 */
export function firstCorrection(reply: string): string {
	if (reply.trim().length === 0) return EMPTY_REPLY_CORRECTION;
	if (hasMalformedToolCall(reply)) return MALFORMED_ARGUMENTS_CORRECTION;
	return TOOL_PROTOCOL_CORRECTIONS[0];
}

/** Appended when an attempt is retried after hitting the attempt deadline: a cut-off attempt was a stalled stream or the agent spending its whole turn on tool calls the host refuses. */
export const ATTEMPT_TIMEOUT_CORRECTION =
	"\n\nYour previous attempt was cut off before it finished. Do not call any tool natively: this host refuses it and nothing ran. Reply now with TOOL_CALL lines only (or the final answer as plain text if the task is complete).";
