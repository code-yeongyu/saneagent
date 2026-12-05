#!/usr/bin/env node
// A test or example that names a generated catalog model by a literal (provider, id) pair breaks the
// day the daily catalog refresh drops that id upstream: the typecheck rejects the literal (the id
// parameter is the generated id union) and the lookup returns undefined at runtime. The refresh PR
// then stays red and its auto-merge never fires (senpi#2584). Tests pick a catalog model by
// capability (`catalogModel` in packages/ai/test/catalog-models.ts) or build a fixture model instead.
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dataDir = fileURLToPath(new URL("../../packages/ai/src/providers/data/", import.meta.url));
// Only providers whose catalog the refresh regenerates are hazards; runtime-registered test
// providers (faux, extension fixtures) keep the ids their tests register.
const generatedProviders = new Set(
	readdirSync(dataDir)
		.filter((name) => name.endsWith(".json") && !name.startsWith("."))
		.map((name) => name.slice(0, -".json".length)),
);

const lookupCallees = new Set(["getModel", "getBuiltinModel", "getBuiltinImageModel"]);
const testFile = /(?:^|\/)(?:test|tests|__tests__|examples)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

const literalString = (node) => {
	if (node?.type === "Literal" && typeof node.value === "string") return node.value;
	if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0]?.value.cooked;
	return undefined;
};

const calleeName = (callee) => {
	if (callee.type === "Identifier") return callee.name;
	if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier")
		return callee.property.name;
	return undefined;
};

export default {
	meta: {
		type: "problem",
		docs: { description: "Disallow literal generated-catalog (provider, id) lookups in tests and examples" },
	},
	create(context) {
		const filename = (context.filename ?? context.getFilename()).split("\\").join("/");
		if (!testFile.test(filename)) return {};
		return {
			CallExpression(node) {
				const name = calleeName(node.callee);
				const isLookup = lookupCallees.has(name) || (name === "find" && node.callee.type === "MemberExpression");
				if (!isLookup) return;
				const provider = literalString(node.arguments[0]);
				if (provider === undefined || !generatedProviders.has(provider)) return;
				if (literalString(node.arguments[1]) === undefined) return;
				context.report({
					node,
					message: `Literal catalog lookup of a "${provider}" model: the daily catalog refresh can drop the id. Pick one with catalogModel() or build a fixture model (senpi#2584).`,
				});
			},
		};
	},
};
