import { Ajv } from "ajv";
import { expect, test } from "vitest";
import { bridgeTools } from "../../src/core/extensions/builtin/antigravity-acp/stream.ts";

const ajv = new Ajv({ strict: false });
const bookLookup = {
	type: "object",
	properties: { author: { type: "string" }, title: { type: "string" } },
	oneOf: [{ required: ["author"] }, { required: ["title"] }],
};

const cases: { name: string; schema: Record<string, unknown>; samples: [unknown, boolean][] }[] = [
	{
		name: "book lookup by exactly one field",
		schema: bookLookup,
		samples: [
			[{ author: "Ishiguro" }, true],
			[{ title: "Klara" }, true],
			[{}, false],
			[{ author: "Ishiguro", title: "Klara" }, false],
		],
	},
	{
		name: "overlapping nested choices",
		schema: { type: "array", items: { oneOf: [{ const: "a" }, { const: "a" }, { const: "b" }] } },
		samples: [
			[["a"], false],
			[["b"], true],
			[["other"], false],
		],
	},
	{
		name: "an enum intersected with alternatives",
		schema: { type: "string", enum: ["a"], anyOf: [{ const: "a" }, { const: "b" }] },
		samples: [
			["a", true],
			["b", false],
		],
	},
	{
		name: "simultaneous union keywords",
		schema: { anyOf: [{ const: 1 }, { const: 2 }], oneOf: [{ const: 2 }, { const: 3 }] },
		samples: [
			[1, false],
			[2, true],
			[3, false],
		],
	},
	{
		name: "literal values and integer branches",
		schema: {
			anyOf: [
				{ type: "integer", const: 1.5 },
				{ type: "integer", const: 2 },
			],
		},
		samples: [
			[1.5, false],
			[2, true],
		],
	},
	{
		name: "branch-local additional property constraints",
		schema: {
			type: "object",
			properties: { title: { type: "string" } },
			anyOf: [{ properties: { title: { type: "string" } }, additionalProperties: { type: "number" } }],
		},
		samples: [
			[{ title: "Klara", pages: 304 }, true],
			[{ title: "Klara", pages: "many" }, false],
		],
	},
];

test.each(cases)("advertised schema accepts the same inputs: $name", ({ schema, samples }) => {
	const source = ajv.compile(schema);
	const [tool] = bridgeTools([{ name: "book_lookup", description: "Find a book", parameters: schema as never }], []);
	if (!tool) throw new Error("book_lookup was omitted");
	const advertised = ajv.compile(tool.inputSchema);
	for (const [input, expected] of samples) {
		expect(source(input)).toBe(expected);
		expect(advertised(input)).toBe(expected);
	}
});
