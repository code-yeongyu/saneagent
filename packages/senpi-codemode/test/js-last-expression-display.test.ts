import { describe, expect, it } from "vitest";
import { parseJavaScriptResult, runJavaScriptCell, withJavaScriptKernel } from "./eval/js-kernel-harness.ts";

describe("JavaScript kernel last-expression display bounds (C4)", () => {
	for (const { name, code, probe, expected } of [
		{
			name: "suppresses simple assignment (=)",
			code: "let c4Simple = 0;\nc4Simple = { big: [1, 2, 3] }",
			probe: "c4Simple",
			expected: { big: [1, 2, 3] },
		},
		{
			name: "suppresses compound assignment (+=)",
			code: "let c4Compound = 10;\nc4Compound += 32",
			probe: "c4Compound",
			expected: 42,
		},
		{
			name: "suppresses object destructuring assignment",
			code: "let c4ObjA = 0, c4ObjB = 0;\n({ a: c4ObjA, b: c4ObjB } = { a: 1, b: 2 })",
			probe: "[c4ObjA, c4ObjB]",
			expected: [1, 2],
		},
		{
			name: "suppresses array destructuring assignment",
			code: "let c4ArrA = 0, c4ArrB = 0;\n[c4ArrA, c4ArrB] = [3, 4]",
			probe: "[c4ArrA, c4ArrB]",
			expected: [3, 4],
		},
		{
			name: "suppresses member assignment (globalThis.AGG = ...)",
			code: 'globalThis.AGG = { items: ["a", "b"] }',
			probe: "globalThis.AGG",
			expected: { items: ["a", "b"] },
		},
		{
			name: "suppresses logical assignments (&&=, ||=, ??=)",
			code: "let c4And = 1, c4Or = 0, c4Nullish = null;\nc4And &&= 2;\nc4Or ||= 3;\nc4Nullish ??= 4",
			probe: "[c4And, c4Or, c4Nullish]",
			expected: [2, 3, 4],
		},
		{
			name: "suppresses top-level const declaration",
			code: 'const c4Decl = { payload: "large" }',
			probe: "c4Decl",
			expected: { payload: "large" },
		},
		{
			name: "suppresses parenthesized destructuring assignment with leading and trailing comments",
			code: "let c4ComA = 0, c4ComB = 0;\n/* unpack */ ({ a: c4ComA, b: c4ComB } = { a: 5, b: 6 }) // trailing",
			probe: "[c4ComA, c4ComB]",
			expected: [5, 6],
		},
		{
			name: "suppresses comma sequence whose final sub-expression is an assignment",
			code: "let c4SeqA = 0, c4SeqB = 0;\nc4SeqA = 1, c4SeqB = 2",
			probe: "[c4SeqA, c4SeqB]",
			expected: [1, 2],
		},
	]) {
		it(name, async () => {
			await withJavaScriptKernel(async (kernel) => {
				const assignRun = await runJavaScriptCell(kernel, code);
				expect(assignRun.result.ok).toBe(true);
				if (assignRun.result.ok) expect(assignRun.result.valueRepr).toBeUndefined();

				const readBack = await runJavaScriptCell(kernel, probe);
				expect(parseJavaScriptResult(readBack.result)).toEqual(expected);
			});
		});
	}

	for (const { name, code, expected } of [
		{ name: "keeps equality comparison (===)", code: "1 === 1", expected: true },
		{ name: "keeps inequality comparison (!==)", code: "1 !== 2", expected: true },
		{ name: "keeps parenthesized object literal", code: "({ a: 1, b: 2 })", expected: { a: 1, b: 2 } },
		{ name: "keeps call with inner default/assignment expression", code: "((x = 41) => x + 1)()", expected: 42 },
		{ name: "keeps explicit return of assignment", code: "let c4Ret = 0; return (c4Ret = 99);", expected: 99 },
		{
			name: "keeps comma sequence whose final sub-expression is not an assignment",
			code: "let c4CommaVal = 0;\nc4CommaVal = 40, c4CommaVal + 2",
			expected: 42,
		},
		{
			name: "keeps parenthesized comma sequence ending in a non-assignment expression",
			code: "let c4ParenComma = 0;\n(c4ParenComma = [1, 2, 3], c4ParenComma.length)",
			expected: 3,
		},
	]) {
		it(name, async () => {
			await withJavaScriptKernel(async (kernel) => {
				const run = await runJavaScriptCell(kernel, code);
				expect(parseJavaScriptResult(run.result)).toEqual(expected);
			});
		});
	}

	it("caps auto-displayed 1 MB value at 8,192 bytes with a total-bytes marker", async () => {
		await withJavaScriptKernel(async (kernel) => {
			const run = await runJavaScriptCell(kernel, '"x".repeat(1024 * 1024)');
			expect(run.result.ok).toBe(true);
			if (!run.result.ok) throw new Error(run.result.error.message);
			const repr = run.result.valueRepr;
			expect(repr).toBeDefined();
			if (repr === undefined) throw new Error("expected valueRepr");
			expect(Buffer.byteLength(repr, "utf8")).toBeLessThanOrEqual(8_192);
			expect(repr).toContain(String(1024 * 1024 + 2));
		});
	});

	it("caps multi-byte UTF-8 values at 8,192 bytes without splitting characters", async () => {
		await withJavaScriptKernel(async (kernel) => {
			const run = await runJavaScriptCell(kernel, '"한".repeat(4_000)');
			expect(run.result.ok).toBe(true);
			if (!run.result.ok) throw new Error(run.result.error.message);
			const repr = run.result.valueRepr;
			expect(repr).toBeDefined();
			if (repr === undefined) throw new Error("expected valueRepr");
			expect(Buffer.byteLength(repr, "utf8")).toBeLessThanOrEqual(8_192);
			expect(repr).not.toContain("\uFFFD");
			expect(repr).toContain(String(4_000 * 3 + 2));
		});
	});
});
