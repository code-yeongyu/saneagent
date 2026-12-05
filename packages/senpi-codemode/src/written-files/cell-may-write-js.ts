import { parse, type ParseResult } from "@babel/parser";
import { isSafeJsCallable, isSafeJsModule, isSafeToolName, isUnsafeJsMethod } from "./cell-may-write-tables.ts";

type AstNode = Record<string, unknown>;

export function jsMayWrite(code: string, isolated: boolean): boolean {
	let ast: ParseResult;
	try {
		ast = parse(code, {
			sourceType: "unambiguous",
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: true,
			plugins: ["typescript"],
		});
	} catch {
		return true;
	}
	return walkJsNode(ast, collectJsLocals(ast), isolated);
}

function collectJsLocals(root: unknown): Set<string> {
	const names = new Set<string>();
	visit(root, (node) => {
		const type = node.type;
		if (type === "FunctionDeclaration" || type === "ClassDeclaration" || type === "VariableDeclarator") {
			addPatternNames(node.id, names);
		} else if ((type === "ArrowFunctionExpression" || type === "FunctionExpression") && Array.isArray(node.params)) {
			for (const param of node.params) addPatternNames(param, names);
		}
		return false;
	});
	return names;
}

function addPatternNames(pattern: unknown, names: Set<string>): void {
	if (!isNode(pattern)) return;
	if (pattern.type === "Identifier" && typeof pattern.name === "string") names.add(pattern.name);
	else if (pattern.type === "AssignmentPattern") addPatternNames(pattern.left, names);
	else if (pattern.type === "RestElement") addPatternNames(pattern.argument, names);
	else if (pattern.type === "ArrayPattern" && Array.isArray(pattern.elements)) {
		for (const element of pattern.elements) addPatternNames(element, names);
	} else if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties)) {
		for (const property of pattern.properties) {
			if (isNode(property)) {
				addPatternNames(property.type === "RestElement" ? property.argument : property.value, names);
			}
		}
	}
}

function walkJsNode(root: unknown, locals: ReadonlySet<string>, isolated: boolean): boolean {
	return visit(root, (node) => {
		const type = node.type;
		if (type === "TaggedTemplateExpression") return !isolated;
		if (type === "ImportDeclaration") {
			if (isolated) return false;
			const source = isNode(node.source) && typeof node.source.value === "string" ? node.source.value : "";
			return !isSafeJsModule(source);
		}
		if (type === "ImportExpression") {
			if (isolated) return false;
			const source = isNode(node.source) && node.source.type === "StringLiteral" ? String(node.source.value) : "";
			return !isSafeJsModule(source);
		}
		if (type === "CallExpression" || type === "OptionalCallExpression" || type === "NewExpression") {
			return jsCallMayWrite(node.callee, locals, isolated);
		}
		return false;
	});
}

function jsCallMayWrite(callee: unknown, locals: ReadonlySet<string>, isolated: boolean): boolean {
	if (!isNode(callee)) return true;
	if (callee.type === "Identifier" && typeof callee.name === "string") {
		if (isolated) return callee.name === "agent";
		return !isSafeJsCallable(callee.name) && !locals.has(callee.name);
	}
	if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
		if (callee.computed === true) return true;
		const prop = isNode(callee.property) && callee.property.type === "Identifier" ? String(callee.property.name) : "";
		if (prop === "") return true;
		const obj = callee.object;
		if (isNode(obj) && obj.type === "Identifier" && (obj.name === "tool" || obj.name === "tools")) {
			return !isSafeToolName(prop);
		}
		if (isolated) return false;
		if (isNode(obj) && obj.type === "Identifier") {
			if (obj.name === "globalThis" || obj.name === "window" || obj.name === "self") return true;
			if (obj.name === "Bun" && (prop === "write" || prop === "spawn" || prop === "spawnSync" || prop === "$")) {
				return true;
			}
		}
		return isUnsafeJsMethod(prop);
	}
	if (callee.type === "ArrowFunctionExpression" || callee.type === "FunctionExpression") return false;
	return !isolated;
}

function isNode(value: unknown): value is AstNode {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string";
}

function visit(value: unknown, predicate: (node: AstNode) => boolean): boolean {
	if (Array.isArray(value)) return value.some((item) => visit(item, predicate));
	if (!isNode(value)) return false;
	if (predicate(value)) return true;
	for (const [key, child] of Object.entries(value)) {
		if (key === "loc" || key === "start" || key === "end" || key === "tokens" || key === "comments") continue;
		if (visit(child, predicate)) return true;
	}
	return false;
}
