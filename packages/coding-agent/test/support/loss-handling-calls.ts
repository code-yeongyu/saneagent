/**
 * The `lockWithLossHandling` calls of one file, read from its syntax tree (senpi#8321, senpi#8443): a call is found
 * however its callee is spelled, its `onLost` counts only when no value it can take is absent, and any other reference
 * to the function (an alias, `.call(`, a member, a destructured or string-keyed lookup, a renamed import) is reported
 * instead of passing unseen.
 */
import type { Node } from "oxc-parser";
import { parse, staticString, unwrapped, walk } from "./js-ast.ts";

const NAME = "lockWithLossHandling";

interface LossHandlingCall {
	readonly at: number;
	readonly passesOnLost: boolean;
}

interface LossHandlingUses {
	readonly calls: readonly LossHandlingCall[];
	readonly misuses: readonly string[];
}

function keyName(key: Node, computed = false): string | undefined {
	if (key.type === "Identifier" && !computed) return key.name;
	return staticString(key);
}

/**
 * `undefined`, `null` and `void <x>` restore the default: a lost lock is only logged. Type-only wrappers keep the value,
 * and an operator that can yield an absent operand can leave the lock without a handler.
 */
function isAbsentValue(wrapped: Node): boolean {
	const value = unwrapped(wrapped);
	switch (value.type) {
		case "Identifier":
			return value.name === "undefined";
		case "Literal":
			return value.value === null && value.raw === "null";
		case "UnaryExpression":
			return value.operator === "void";
		case "ConditionalExpression":
			return isAbsentValue(value.consequent) || isAbsentValue(value.alternate);
		case "LogicalExpression":
			return (value.operator === "&&" && isAbsentValue(value.left)) || isAbsentValue(value.right);
		case "SequenceExpression":
			return value.expressions.length > 0 && isAbsentValue(value.expressions[value.expressions.length - 1] ?? value);
		default:
			return false;
	}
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

/** A destructuring pattern that takes the function out under a key, whatever local name it binds. */
function destructuresName(pattern: Node): boolean {
	return (
		pattern.type === "ObjectPattern" &&
		pattern.properties.some(
			(property) => property.type === "Property" && keyName(property.key, property.computed) === NAME,
		)
	);
}

export function lossHandlingUses(source: string, fileName: string): LossHandlingUses {
	const calls: LossHandlingCall[] = [];
	const misuses = new Set<string>();
	const misuse = `uses ${NAME} other than as a direct call`;
	walk(parse(source, fileName).program, (node, parent) => {
		if (node.type === "ImportSpecifier") {
			if (keyName(node.imported) === NAME && node.local.name !== NAME)
				misuses.add(`imports ${NAME} under another name`);
			return false;
		}
		if (destructuresName(node)) misuses.add(misuse);
		if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === NAME)
			calls.push({ at: node.start, passesOnLost: passesOnLost(node.arguments[1]) });
		if (node.type === "Identifier") {
			if (node.name === NAME && !isDirectCallOrKey(node, parent)) misuses.add(misuse);
			return true;
		}
		// A string that spells the name (a computed member, `Reflect.get`, a computed key) looks the function up by value;
		// only a plain key of an object literal is harmless.
		if (staticString(node) === NAME) {
			if (!isDirectCallOrKey(node, parent)) misuses.add(misuse);
			return false;
		}
		return true;
	});
	return { calls, misuses: [...misuses] };
}
