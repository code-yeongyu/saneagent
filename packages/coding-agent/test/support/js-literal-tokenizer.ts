/**
 * A previous-token JavaScript tokenizer for the lock-site scanners: it tells comments, strings and regex literals
 * apart without a parser (senpi#3796, senpi#4035).
 */
/** Keywords after which an expression starts, so a following `/` opens a regex rather than dividing. */
const EXPRESSION_KEYWORDS = new Set([
	"return",
	"typeof",
	"instanceof",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"case",
	"do",
	"else",
	"yield",
	"await",
]);

/**
 * Whether a `/` following `before` opens a regular expression, judged by the previous token as a tokenizer
 * would: an operand (identifier, number, string, closing bracket, postfix `++`/`--`) is followed by a division.
 * A `}` that ends its line closes a block, so a statement (and a regex) can follow it; a keyword spelled as a
 * property name (`obj.in`) is an operand (senpi#4035).
 */
function regexCanStart(before: string): boolean {
	const code = before.trimEnd();
	const last = code.at(-1);
	if (last === undefined) return true;
	if (last === "+" || last === "-") return !code.endsWith(last + last);
	if (last === "}") return before.slice(code.length).includes("\n");
	if (last === ")" || last === "]" || last === '"' || last === "'" || last === "`") return false;
	if (/[\w$]/.test(last)) {
		const word = code.match(/[\w$]+$/)?.[0] ?? "";
		return EXPRESSION_KEYWORDS.has(word) && code.at(-word.length - 1) !== ".";
	}
	return true;
}

/** The end index (exclusive) of the regular expression literal that opens at `start`, flags included. */
function regexLiteralEnd(source: string, start: number): number {
	let i = start + 1;
	let inClass = false;
	while (i < source.length && source[i] !== "\n") {
		const char = source[i];
		if (char === "\\") i += 2;
		else {
			if (char === "[") inClass = true;
			else if (char === "]") inClass = false;
			else if (char === "/" && !inClass) break;
			i++;
		}
	}
	i++;
	while (i < source.length && /[a-z]/i.test(source[i] ?? "")) i++;
	return i;
}

/**
 * Blanks comments while keeping string and regular-expression contents, so a module name inside a string
 * is still seen and a `/*` inside a regex is not mistaken for a comment.
 */
export function withoutComments(source: string): string {
	return tokenized(source, (literal) => literal);
}

/** Comments blanked and every string and regex literal emptied, so only code is left to search. */
export function codeOnly(source: string): string {
	return tokenized(source, (literal) => (literal.startsWith("/") ? "/r/" : '""'));
}

function tokenized(source: string, literal: (text: string) => string): string {
	let out = "";
	let i = 0;
	while (i < source.length) {
		const char = source[i];
		const next = source[i + 1];
		if (char === "/" && next !== "/" && next !== "*" && regexCanStart(out)) {
			const end = regexLiteralEnd(source, i);
			out += literal(source.slice(i, end));
			i = end;
		} else if (char === "/" && next === "/") {
			while (i < source.length && source[i] !== "\n") i++;
		} else if (char === "/" && next === "*") {
			const end = source.indexOf("*/", i + 2);
			const skipped = source.slice(i, end === -1 ? source.length : end + 2);
			out += skipped.replace(/[^\n]/g, " ");
			i += skipped.length;
		} else if (char === '"' || char === "'" || char === "`") {
			const start = i++;
			while (i < source.length && source[i] !== char) i += source[i] === "\\" ? 2 : 1;
			out += literal(source.slice(start, ++i));
		} else {
			out += char;
			i++;
		}
	}
	return out;
}
