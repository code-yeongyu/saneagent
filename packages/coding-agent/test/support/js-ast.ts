/**
 * The lock-site scanners' parsed view of JavaScript source (senpi#4035, senpi#8321): one parse that refuses source it
 * cannot read, a walk that hands each node its parent, and every string the code spells read by its value, so an
 * escape or a concatenation of literals spells the same name as the plain literal.
 */
import { type Comment, type Node, parseSync, type Program, visitorKeys } from "oxc-parser";

interface Parsed {
	readonly program: Program;
	readonly comments: readonly Comment[];
}

/**
 * Parses `source` as TypeScript (a declaration file under its own name). Source that does not parse is refused with an error rather than scanned in part:
 * no reading of it can be trusted to keep every import visible.
 */
export function parse(source: string, fileName = "scanned.ts"): Parsed {
	const { program, comments, errors } = parseSync(fileName, source);
	const [error] = errors;
	if (error) throw new Error(`js-literal-tokenizer cannot tokenize this source: ${error.message}`);
	return { program, comments };
}

function isNode(value: unknown): value is Node {
	return typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";
}

function children(node: Node): Node[] {
	const nodes: Node[] = [];
	for (const key of visitorKeys[node.type] ?? []) {
		const value: unknown = Reflect.get(node, key);
		for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) nodes.push(child);
	}
	return nodes;
}

/** Visits every node depth-first with its parent; `visit` returning false skips that node's children. */
export function walk(node: Node, visit: (node: Node, parent: Node | undefined) => boolean, parent?: Node): void {
	if (!visit(node, parent)) return;
	for (const child of children(node)) walk(child, visit, node);
}

/** The expression under any parentheses and type-only wrappers (`as`, `satisfies`, `!`, `<T>`), which leave the value as is. */
export function unwrapped(node: Node): Node {
	switch (node.type) {
		case "ParenthesizedExpression":
		case "TSAsExpression":
		case "TSSatisfiesExpression":
		case "TSNonNullExpression":
		case "TSTypeAssertion":
			return unwrapped(node.expression);
		default:
			return node;
	}
}

/** The value of a string expression built only from literals (escapes decoded, `+` and templates folded). */
export function staticString(wrapped: Node): string | undefined {
	const node = unwrapped(wrapped);
	switch (node.type) {
		case "Literal":
			return typeof node.value === "string" ? node.value : undefined;
		case "TemplateLiteral": {
			let value = "";
			for (const [index, quasi] of node.quasis.entries()) {
				if (quasi.value.cooked === null) return undefined;
				value += quasi.value.cooked;
				const expression = node.expressions[index];
				if (expression === undefined) continue;
				const substituted = staticString(expression);
				if (substituted === undefined) return undefined;
				value += substituted;
			}
			return value;
		}
		case "BinaryExpression": {
			if (node.operator !== "+") return undefined;
			const left = staticString(node.left);
			const right = staticString(node.right);
			return left === undefined || right === undefined ? undefined : left + right;
		}
		default:
			return undefined;
	}
}

/**
 * Every string value in the program: each largest expression built only from literals, folded, plus the text of each
 * template whose substitutions are not all literals.
 */
export function stringValues(program: Program): string[] {
	const values: string[] = [];
	walk(program, (node) => {
		const value = staticString(node);
		if (value !== undefined) {
			values.push(value);
			return false;
		}
		if (node.type === "TemplateLiteral")
			for (const quasi of node.quasis) if (quasi.value.cooked !== null) values.push(quasi.value.cooked);
		return true;
	});
	return values;
}
