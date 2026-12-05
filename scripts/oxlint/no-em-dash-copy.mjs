#!/usr/bin/env node
// Ported from pingdotgg/t3code#23799. Comments and regex literals are not product copy.
// Scope (senpi#4123): JS/TS strings, templates and JSX text only. Shipped Markdown (skill references, AGENTS.md) and
// non-JS kernel preludes stay unlinted: the em dashes there are guidance prose or comments, much of it vendored, and
// oxlint does not parse those files. Extend the check when one of them starts carrying strings a user or agent reads.
const EM_DASH = "\u2014";
const MESSAGE = "No em dashes in product copy. Use a period, comma, colon, or parentheses instead.";

export default {
	meta: {
		type: "suggestion",
		docs: {
			description: "Disallow em dashes in strings and JSX text that users or agents read.",
		},
	},
	create(context) {
		const check = (node, text) => {
			if (text?.includes(EM_DASH)) context.report({ node, message: MESSAGE });
		};
		return {
			Literal(node) {
				if (typeof node.value === "string") check(node, node.value);
			},
			TemplateElement(node) {
				check(node, node.value.cooked);
			},
			JSXText(node) {
				check(node, node.value);
			},
		};
	},
};
