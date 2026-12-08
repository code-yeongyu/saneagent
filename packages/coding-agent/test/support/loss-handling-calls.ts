/**
 * The `lockWithLossHandling` calls of one file, read from its syntax tree (senpi#8321): a call is found however its
 * callee is spelled, its `onLost` counts only when the option in effect is a handler, and any other reference to the
 * function (an alias, `.call(`, a member, a renamed import) is reported instead of passing unseen.
 */
import type { Node } from "oxc-parser";
import { parse, walk } from "./js-ast.ts";

const NAME = "lockWithLossHandling";

interface LossHandlingCall {
	readonly at: number;
	readonly passesOnLost: boolean;
}

interface LossHandlingUses {
	readonly calls: readonly LossHandlingCall[];
	readonly misuses: readonly string[];
}

function keyName(key: Node): string | undefined {
	if (key.type === "Identifier") return key.name;
	return key.type === "Literal" && typeof key.value === "string" ? key.value : undefined;
}

/** `undefined`, `null` and `void <x>` restore the default: a lost lock is only logged. */
function isAbsentValue(value: Node): boolean {
	return (
		(value.type === "Identifier" && value.name === "undefined") ||
		(value.type === "Literal" && value.value === null && value.raw === "null") ||
		(value.type === "UnaryExpression" && value.operator === "void")
	);
}

/** The options literal sets `onLost` to a handler as its last word: no later key, accessor or spread replaces it. */
function passesOnLost(options: Node | undefined): boolean {
	if (options?.type !== "ObjectExpression") return false;
	const last = options.properties.findLastIndex(
		(property) => property.type === "SpreadElement" || property.computed || keyName(property.key) === "onLost",
	);
	const property = options.properties[last];
	if (property === undefined || property.type === "SpreadElement" || property.computed) return false;
	return property.kind === "init" && !property.method && !isAbsentValue(property.value);
}

/** A reference that is the callee of a direct call, or the name of a property key, is the only allowed use. */
function isDirectCallOrKey(node: Node, parent: Node | undefined): boolean {
	if (parent?.type === "CallExpression") return parent.callee === node;
	return parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand;
}

export function lossHandlingUses(source: string, fileName: string): LossHandlingUses {
	const calls: LossHandlingCall[] = [];
	const misuses = new Set<string>();
	walk(parse(source, fileName).program, (node, parent) => {
		if (node.type === "ImportSpecifier") {
			if (keyName(node.imported) === NAME && node.local.name !== NAME)
				misuses.add(`imports ${NAME} under another name`);
			return false;
		}
		if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === NAME)
			calls.push({ at: node.start, passesOnLost: passesOnLost(node.arguments[1]) });
		if (node.type === "Identifier" && node.name === NAME && !isDirectCallOrKey(node, parent))
			misuses.add(`uses ${NAME} other than as a direct call`);
		return true;
	});
	return { calls, misuses: [...misuses] };
}
