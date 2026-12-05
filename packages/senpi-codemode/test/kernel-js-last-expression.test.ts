import { describe, expect, it } from "vitest";
import { parseJavaScriptResult, runJavaScriptCell, withJavaScriptKernel } from "./eval/js-kernel-harness.ts";

describe("JavaScript kernel last-expression capture", () => {
	// One fresh kernel per row: each row is a single cell whose value is the captured last expression.
	for (const { name, code, expected } of [
		{
			name: "captures a parenthesized expression statement after a completed block",
			code: "if (true) {}\n(42)",
			expected: 42,
		},
		{
			name: "suppresses echo for a final declaration without a trailing comment",
			code: "const captureFinalPlain = 9",
			expected: undefined,
		},
		{
			name: "suppresses echo for a final declaration with a trailing comment",
			code: "const captureFinalCommented = 7 // note",
			expected: undefined,
		},
		{
			name: "keeps a division continuation split across lines as one statement",
			code: "const captureDivBase = 8;\ncaptureDivBase /\n2",
			expected: 4,
		},
		{
			name: "keeps an await operand on the next line as one statement",
			code: "await\nPromise.resolve(42)",
			expected: 42,
		},
		{
			name: "invokes tagged templates split across lines",
			code: "const captureTag = () => 123;\ncaptureTag\n`raw`",
			expected: 123,
		},
		{
			name: "captures the last expression after a regex following a control condition",
			code: 'if (true) /[(]/.test("(")\n42',
			expected: 42,
		},
		{
			name: "captures the last expression when a nested function contains return",
			code: "const captureNestedReturn = (() => { return 1; })();\ncaptureNestedReturn + 41",
			expected: 42,
		},
		{
			name: "captures the last expression after a try/catch helper that returns",
			code: [
				"const captureHelperReturn = async () => { try { return await Promise.resolve(21); } catch (error) { return -1; } };",
				"(await captureHelperReturn()) * 2",
			].join("\n"),
			expected: 42,
		},
		{
			name: "captures the last expression when return appears only inside a string or comment",
			code: 'const captureReturnWord = "return"; // return here\ncaptureReturnWord.length',
			expected: 6,
		},
		{
			name: "treats a property named return as a plain member access",
			code: 'const captureReturnProperty = { return: 1 };\ncaptureReturnProperty.return\n"ok"',
			expected: "ok",
		},
		{ name: "keeps a genuine top-level return as the cell value", code: "if (true) return 42;\n0", expected: 42 },
		{
			name: "suppresses capture for a top-level return even when that return does not fire",
			code: 'if (false) return 1;\n"tail"',
			expected: undefined,
		},
	]) {
		it(name, async () => {
			await withJavaScriptKernel(async (kernel) => {
				const run = await runJavaScriptCell(kernel, code);

				expect(parseJavaScriptResult(run.result)).toEqual(expected);
			});
		});
	}

	it("runs labeled final statements without capturing them", async () => {
		await withJavaScriptKernel(async (kernel) => {
			const run = await runJavaScriptCell(kernel, "captureLabel: { break captureLabel; }");

			expect(run.result.ok).toBe(true);
		});
	});

	// senpi#7381: a block holding `await using` followed by a statement on the same line was wrapped as `return { ... }`.
	it("runs a block with await using followed by a statement on the same line", async () => {
		await withJavaScriptKernel(async (kernel) => {
			const run = await runJavaScriptCell(
				kernel,
				'var usingEvents = []; { await using x = { async [Symbol.asyncDispose]() { usingEvents.push("closed"); } }; usingEvents.push("used"); } usingEvents',
			);

			expect(parseJavaScriptResult(run.result)).toEqual(["used", "closed"]);
		});
	});

	it("runs a cell that is one block statement holding a using declaration", async () => {
		await withJavaScriptKernel(async (kernel) => {
			const block = await runJavaScriptCell(
				kernel,
				'globalThis.usingBlock = []; { using x = { [Symbol.dispose]() { usingBlock.push("closed"); } }; usingBlock.push("used"); }',
			);
			const after = await runJavaScriptCell(kernel, "usingBlock");

			expect(block.result.ok).toBe(true);
			expect(parseJavaScriptResult(after.result)).toEqual(["used", "closed"]);
		});
	});

	it("disposes bare top-level using declarations when the cell ends and keeps using as a name", async () => {
		await withJavaScriptKernel(async (kernel) => {
			const bare = await runJavaScriptCell(
				kernel,
				[
					"globalThis.bareUsing = [];",
					'using syncRes = { [Symbol.dispose]() { bareUsing.push("sync"); } }',
					'await using asyncRes = { async [Symbol.asyncDispose]() { bareUsing.push("async"); } }',
				].join("\n"),
			);
			const after = await runJavaScriptCell(kernel, "bareUsing");
			const name = await runJavaScriptCell(kernel, "const using = 40;\nusing + 2");

			expect(bare.result.ok).toBe(true);
			expect(parseJavaScriptResult(after.result)).toEqual(["async", "sync"]);
			expect(parseJavaScriptResult(name.result)).toBe(42);
		});
	});
});
