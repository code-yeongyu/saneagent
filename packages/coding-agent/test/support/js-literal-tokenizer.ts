/**
 * The lock-site scanners' view of JavaScript source: comments, strings, templates and regex literals located by
 * a parser rather than guessed from the previous token (senpi#3796, senpi#4035). Whether a `/` opens a regex or
 * divides depends on the grammar (a `}` closing an object literal is an operand, one closing a block is not, on
 * any line), so only a parser tells them apart; a guess in either direction turns a later `//` into a fake
 * comment and hides the code after it. Every view keeps the source's length and offsets.
 */
import { Visitor } from "oxc-parser";
import { parse } from "./js-ast.ts";

interface Span {
	readonly start: number;
	readonly end: number;
}

interface Tokens {
	readonly comments: readonly Span[];
	/** The text inside each string, regex and template quasi; delimiters and `${...}` code stay outside. */
	readonly literalContents: readonly Span[];
}

function tokens(source: string, fileName?: string): Tokens {
	const { program, comments } = parse(source, fileName);
	const literalContents: Span[] = [];
	new Visitor({
		Literal(node) {
			if ("regex" in node)
				literalContents.push({ start: node.start + 1, end: node.end - node.regex.flags.length - 1 });
			else if (typeof node.value === "string") literalContents.push({ start: node.start + 1, end: node.end - 1 });
		},
		TemplateElement(node) {
			literalContents.push({ start: node.start, end: node.end });
		},
	}).visit(program);
	return { comments, literalContents };
}

function blanked(source: string, spans: readonly Span[]): string {
	const chars = source.split("");
	for (const { start, end } of spans) for (let i = start; i < end; i++) if (chars[i] !== "\n") chars[i] = " ";
	return chars.join("");
}

/**
 * Blanks comments while keeping string and regular-expression contents, so a module name inside a string
 * is still seen and a `/*` inside a regex is not mistaken for a comment.
 */
export function withoutComments(source: string, fileName?: string): string {
	return blanked(source, tokens(source, fileName).comments);
}

/**
 * Comments and the contents of every string, regex and template quasi blanked, so only code is left to search:
 * a parenthesis, a quote, `...` or a name inside a literal can neither end a call early nor stand in for code.
 */
export function codeOnly(source: string, fileName?: string): string {
	const { comments, literalContents } = tokens(source, fileName);
	return blanked(source, [...comments, ...literalContents]);
}
