import { parse, type ParseResult } from "@babel/parser";
import {
	isRestrictedJsGlobal,
	isSafeJsCallable,
	isSafeJsMethod,
	isSafeJsModule,
	isSafeToolName,
} from "./cell-may-write-tables.ts";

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
	return walkJsNode(ast, collectDeclaredFunctions(ast), isolated);
}

function collectDeclaredFunctions(root: unknown): Set<string> {
	const names = new Set<string>();
	visit(root, (node) => {
		if (node.type === "FunctionDeclaration" && isNode(node.id) && typeof node.id.name === "string") {
			names.add(node.id.name);
		}
		return false;
	});
	return names;
}

function isSafeToolCallNode(node: AstNode): boolean {
	if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return false;
	const callee = node.callee;
	if (!isNode(callee)) return false;
	if (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") return false;
	if (callee.computed === true) return false;
	const obj = callee.object;
	const prop = callee.property;
	if (!isNode(obj) || obj.type !== "Identifier" || (obj.name !== "tool" && obj.name !== "tools")) return false;
	if (!isNode(prop) || prop.type !== "Identifier" || typeof prop.name !== "string") return false;
	return isSafeToolName(prop.name);
}

function walkJsNode(root: unknown, declaredFunctions: ReadonlySet<string>, isolated: boolean): boolean {
	return visit(root, (node, parent, key) => {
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
		if (type === "Identifier" && typeof node.name === "string") {
			const isPropertyKey =
				(isNode(parent) &&
					(parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") &&
					key === "property" &&
					parent.computed !== true) ||
				(isNode(parent) && parent.type === "ObjectProperty" && key === "key" && parent.computed !== true);
			if (!isPropertyKey) {
				if (node.name === "tool" || node.name === "tools") {
					const inSafeToolMember =
						isNode(parent) &&
						(parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") &&
						key === "object" &&
						parent.computed !== true &&
						isNode(parent.property) &&
						parent.property.type === "Identifier" &&
						typeof parent.property.name === "string" &&
						isSafeToolName(parent.property.name);
					if (!inSafeToolMember) return true;
				} else if (!isolated && isRestrictedJsGlobal(node.name)) {
					return true;
				}
			}
		}
		if (type === "CallExpression" || type === "OptionalCallExpression" || type === "NewExpression") {
			if (isSafeToolCallNode(node)) return false;
			return jsCallMayWrite(node.callee, declaredFunctions, isolated);
		}
		return false;
	});
}

function jsCallMayWrite(callee: unknown, declaredFunctions: ReadonlySet<string>, isolated: boolean): boolean {
	if (!isNode(callee)) return true;
	if (callee.type === "Identifier" && typeof callee.name === "string") {
		if (isolated) return callee.name === "agent";
		return !isSafeJsCallable(callee.name) && !declaredFunctions.has(callee.name);
	}
	if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
		if (callee.computed === true) return !isolated;
		const prop = isNode(callee.property) && callee.property.type === "Identifier" ? String(callee.property.name) : "";
		if (prop === "") return true;
		const obj = callee.object;
		if (isNode(obj) && obj.type === "Identifier" && (obj.name === "tool" || obj.name === "tools")) {
			return !isSafeToolName(prop);
		}
		if (isolated) return false;
		return !isSafeJsMethod(prop);
	}
	if (callee.type === "ArrowFunctionExpression" || callee.type === "FunctionExpression") return false;
	return !isolated;
}

function isNode(value: unknown): value is AstNode {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string";
}

function visit(
	value: unknown,
	predicate: (node: AstNode, parent: AstNode | undefined, key: string | undefined) => boolean,
	parent?: AstNode,
	key?: string,
): boolean {
	if (Array.isArray(value)) return value.some((item) => visit(item, predicate, parent, key));
	if (!isNode(value)) return false;
	if (predicate(value, parent, key)) return true;
	for (const [childKey, child] of Object.entries(value)) {
		if (
			childKey === "loc" ||
			childKey === "start" ||
			childKey === "end" ||
			childKey === "tokens" ||
			childKey === "comments"
		) {
			continue;
		}
		if (visit(child, predicate, value, childKey)) return true;
	}
	return false;
}
