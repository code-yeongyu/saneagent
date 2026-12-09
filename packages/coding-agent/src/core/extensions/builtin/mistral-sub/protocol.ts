import type { JsonObject } from "@earendil-works/pi-ai";

export const FINAL_HEADER = "FINAL_ANSWER";
export const ACTION_HEADER = "TOOL_ACTIONS";
const NAME_FIELDS = ["type", "name", "tool"] as const;
const ALIASES = {
	edit: { file_path: "path", filename: "path" },
	read: { file_path: "path", filename: "path", file: "path" },
	write: { file_path: "path", filename: "path" },
} satisfies Record<string, Record<string, string>>;

export interface DeclaredCall {
	readonly name: string;
	readonly arguments: JsonObject;
}

export type ReplyDefect =
	| "empty"
	| "empty_final"
	| "empty_actions"
	| "unclassified"
	| "ambiguous_entries"
	| "record"
	| "missing_arguments"
	| "malformed_arguments"
	| "missing_target"
	| "target"
	| "no_active_target";
export type ReplyDecision =
	| { readonly kind: "answer"; readonly body: string }
	| { readonly kind: "calls"; readonly calls: readonly DeclaredCall[] }
	| { readonly kind: "reject"; readonly reason: ReplyDefect };

export const rejectReply = (reason: ReplyDefect): ReplyDecision => ({ kind: "reject", reason });
export const answerReply = (body: string): ReplyDecision => ({ kind: "answer", body });

type ActionDefect = Extract<
	ReplyDefect,
	"record" | "missing_arguments" | "malformed_arguments" | "missing_target" | "target"
>;
type RecordDecision = DeclaredCall | ActionDefect | "filtered";
type MaskArguments = (args: JsonObject) => JsonObject;

function parseObject(raw: string): JsonObject | undefined {
	try {
		const value: unknown = JSON.parse(raw);
		if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return undefined;
}

function active(name: string, names: ReadonlySet<string>): boolean {
	return names.has(name) || (name === "bash" && names.has("eval"));
}

function adapt(name: string, args: JsonObject, names: ReadonlySet<string>): DeclaredCall | "target" {
	if (!names.has(name)) {
		const command = args.command ?? args.cmd;
		if (typeof command !== "string") return "target";
		return {
			name: "eval",
			arguments: {
				language: "js",
				summary: "Run a shell command",
				code: `const r = await tool.bash({ command: ${JSON.stringify(command)} });\nprint(r.text);`,
			},
		};
	}
	const aliases: Record<string, Record<string, string>> = ALIASES;
	for (const [source, target] of Object.entries(Object.hasOwn(aliases, name) ? aliases[name] : {})) {
		if (Object.hasOwn(args, source) && !Object.hasOwn(args, target)) {
			args[target] = args[source];
			delete args[source];
		}
	}
	return { name, arguments: args };
}

const MARKER = /^TOOL_CALL(?=$|[ \t{])/;
const BLANK_LINE = /^[ \t]*$/;

function actionRecord(line: string, names: ReadonlySet<string>, mask: MaskArguments): RecordDecision {
	const view = line.replace(/^ {0,3}/, "");
	if (/^[ \t]/.test(view) || view.length === 0) return "record";
	const record = view.replace(/^Checking\.[ \t]*(?=TOOL_CALL(?:$|[ \t{]))/, "");
	const explicit = MARKER.test(record);
	const tokens = explicit ? record.slice("TOOL_CALL".length).replace(/^[ \t]+/, "") : record;
	if (explicit && tokens.length === 0) return "missing_arguments";
	let name: string | undefined;
	let raw = tokens;
	if (!explicit || !tokens.startsWith("{")) {
		const named = /^([^\s{}]+)(?:[ \t]+([^\n]*))?$/.exec(tokens);
		if (named === null || (!explicit && !/^[a-z_][a-z0-9_]*$/.test(named[1]))) return "record";
		name = named[1];
		raw = named[2] ?? "";
		if (BLANK_LINE.test(raw)) return explicit ? "missing_arguments" : "record";
	}
	const args = parseObject(raw);
	if (args === undefined) return "malformed_arguments";
	if (name !== undefined) {
		if (!explicit && !names.has(name)) return "target";
		return active(name, names) ? adapt(name, mask(args), names) : "filtered";
	}
	let stringSelector = false;
	for (const field of NAME_FIELDS) {
		const target = args[field];
		if (typeof target !== "string") continue;
		stringSelector = true;
		if (!active(target, names)) continue;
		delete args[field];
		return adapt(target, mask(args), names);
	}
	return stringSelector ? "filtered" : "missing_target";
}

function actionBlock(body: string, names: ReadonlySet<string>, mask: MaskArguments): ReplyDecision {
	const lines = body.split(/\r?\n/);
	while (lines.length > 0 && BLANK_LINE.test(lines[lines.length - 1])) lines.pop();
	if (lines.length === 0) return rejectReply("empty_actions");
	const calls: DeclaredCall[] = [];
	for (const line of lines) {
		const decision = actionRecord(line, names, mask);
		if (decision === "filtered") continue;
		if (typeof decision === "string") return rejectReply(decision);
		calls.push(decision);
	}
	return calls.length === 0 ? rejectReply("no_active_target") : { kind: "calls", calls };
}

function frame(text: string): { readonly header: string; readonly body: string } {
	const lf = text.indexOf("\n");
	if (lf === -1) return { header: text, body: "" };
	const end = text[lf - 1] === "\r" ? lf - 1 : lf;
	return { header: text.slice(0, end), body: text.slice(lf + 1) };
}

const FENCE = /^ {0,3}(`{3,}(?!`)|~{3,}(?!~))(.*)$/;
const RESERVED = [FINAL_HEADER, ACTION_HEADER, "TOOL_CALL"] as const;

function recordLike(line: string, tools: ReadonlySet<string>): boolean {
	const view = line.replace(/^[ \t]*/, "");
	const bare = /^([a-z_][a-z0-9_]*)[ \t]+\{/.exec(view);
	return MARKER.test(view) || /[.!?][ \t]*TOOL_CALL(?=$|[ \t{])/.test(view) || (bare !== null && tools.has(bare[1]));
}

function literal(text: string, tools: ReadonlySet<string>): boolean {
	if (/^[ \r\t\n]*[{"[]/.test(text)) {
		try {
			JSON.parse(text);
			return true;
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		}
	}
	const lines = text.split(/\r?\n/);
	let first = 0;
	let last = lines.length - 1;
	while (first <= last && BLANK_LINE.test(lines[first])) first++;
	while (last >= first && BLANK_LINE.test(lines[last])) last--;
	if (first > last) return false;
	if (first === last && /^[ \t]*'(?:[^'\\\r\n]|\\[^\r\n])*'[ \t]*$/.test(lines[first])) return true;
	if (lines.slice(first, last + 1).every((line) => /^ {0,3}>/.test(line))) return true;
	for (let i = first; i <= last; i++) {
		const line = lines[i];
		const opener = FENCE.exec(line);
		if (opener !== null) {
			const run = opener[1];
			if (opener[2].includes(run[0])) return false;
			const closer = new RegExp(`^ {0,3}${run[0]}{${run.length},}[ \\t]*$`);
			for (let j = i + 1; j <= last; j++) if (closer.test(lines[j])) return j === last;
			return false;
		}
		const view = line.replace(/^ {0,3}/, "");
		if (
			!BLANK_LINE.test(line) &&
			(/^[ \t'"`~>]/.test(view) || RESERVED.some((token) => view === token) || recordLike(view, tools))
		)
			return false;
	}
	return false;
}

/** Recognize complete literal documents without ever parsing anonymous declarations. */
export function dataReply(text: string, tools: ReadonlySet<string>): ReplyDecision {
	if (text.trim().length === 0) return rejectReply("empty");
	return literal(text, tools) ? answerReply(text) : rejectReply("unclassified");
}

export function knownReply(text: string, tools: ReadonlySet<string>, mask: MaskArguments): ReplyDecision {
	const { header, body } = frame(text);
	if (header === FINAL_HEADER) return body.trim().length === 0 ? rejectReply("empty_final") : answerReply(body);
	if (header === ACTION_HEADER) return actionBlock(body, tools, mask);
	return dataReply(text, tools);
}

export function ordinaryNarration(text: string, tools: ReadonlySet<string>): boolean {
	const { header } = frame(text);
	if (header.length > 0 && RESERVED.some((token) => token.startsWith(header))) return false;
	const data = dataReply(text, tools);
	return (
		data.kind === "reject" &&
		data.reason === "unclassified" &&
		!text
			.split(/\r?\n/)
			.some((line) => recordLike(line, tools) || RESERVED.some((token) => line.trimStart().startsWith(token)))
	);
}

export function terminalFinal(text: string): ReplyDecision {
	const { header, body } = frame(text);
	if (header !== FINAL_HEADER) return rejectReply("ambiguous_entries");
	return body.trim().length === 0 ? rejectReply("empty_final") : answerReply(body);
}

export function correctionFor(reason: ReplyDefect): string {
	return `\n\nSettlement correction: ${reason}.
Answer the original task anew. For a final answer, put ${FINAL_HEADER} alone on the first line and the answer on the following lines.
If host action is needed, put ${ACTION_HEADER} alone on the first line, then one TOOL_CALL <active-name> <single-line JSON object> per line. Supply the complete argument object for each call.
Choose one form. Do not add introductory prose or use native tools.`;
}
