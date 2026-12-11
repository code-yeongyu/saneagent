import { describe, expect, it } from "vitest";
import { buildPrompt } from "../../../src/core/extensions/builtin/compaction/prompts.ts";

const UPDATE_HEADER_MARKER = "[INTERNAL COMPACTION UPDATE INSTRUCTION: NOT CONVERSATION HISTORY]";

function countOccurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

function extractTaggedSection(text: string, tag: string): string {
	const open = `<${tag}>\n`;
	const close = `\n</${tag}>`;
	const start = text.indexOf(open);
	expect(start).toBeGreaterThanOrEqual(0);
	const end = text.indexOf(close, start + open.length);
	expect(end).toBeGreaterThanOrEqual(0);
	return text.slice(start + open.length, end);
}

describe("issue #8542: compaction update prompt preserves JS replacement patterns literally", () => {
	it.each([
		["$' (post-match)", "Error: Please use '$' as a tagged template function\nTail line that must survive."],
		["$` (pre-match)", "Prefix with $` backtick-dollar\nSecond line."],
		["$& (matched text)", "Regex replacement $& stays literal."],
		["$$ (escaped dollar)", "Shell PID $$ and price $$100 stay doubled."],
		["all combined", "Mix: $' and $` and $& and $$ and $1 and $01 and $<name>."],
	])("preserves %s inside previousSummary without corrupting XML framing", (_label, summary) => {
		const { user } = buildPrompt({ variant: "update", previousSummary: summary });

		expect(countOccurrences(user, "<previous-summary>\n")).toBe(1);
		expect(countOccurrences(user, "\n</previous-summary>")).toBe(1);
		expect(countOccurrences(user, UPDATE_HEADER_MARKER)).toBe(1);
		expect(extractTaggedSection(user, "previous-summary")).toBe(summary);
	});

	it.each([
		["single $ patterns", "Keep $', $`, $&, $$ verbatim in intent."],
		["double-$ patterns ($$', $$`, $$&, $$$$)", "Keep $$', $$`, $$&, and $$$$ verbatim in intent."],
		["placeholder token collision", "Literal {{previousSummary}} and {{taskIntent}} and {{taskIntentInstruction}}."],
	])("preserves %s inside taskIntent across both prompt families", (_label, taskIntent) => {
		const previousSummary = "Previous summary with $' and {{taskIntent}} and $$";
		for (const promptFamily of ["claude", "gpt"] as const) {
			const { user } = buildPrompt({
				variant: "update",
				previousSummary,
				taskIntent,
				promptFamily,
			});

			expect(countOccurrences(user, "<previous-summary>\n")).toBe(1);
			expect(countOccurrences(user, "\n</previous-summary>")).toBe(1);
			expect(countOccurrences(user, "<task-intent>\n")).toBe(1);
			expect(countOccurrences(user, "\n</task-intent>")).toBe(1);
			expect(countOccurrences(user, UPDATE_HEADER_MARKER)).toBe(1);
			expect(extractTaggedSection(user, "previous-summary")).toBe(previousSummary);

			const intentBlock = extractTaggedSection(user, "task-intent");
			expect(intentBlock.startsWith(`${taskIntent}\n`)).toBe(true);
			expect(intentBlock).not.toContain(UPDATE_HEADER_MARKER);
		}
	});

	it("preserves placeholder tokens in taskIntent without expanding them during previousSummary substitution", () => {
		const taskIntent = "Keep {{previousSummary}} and {{taskIntent}} and {{taskIntentInstruction}} verbatim.";
		const previousSummary = "Clean previous summary.";
		for (const promptFamily of ["claude", "gpt"] as const) {
			const { user } = buildPrompt({
				variant: "update",
				previousSummary,
				taskIntent,
				promptFamily,
			});

			expect(countOccurrences(user, "<previous-summary>\n")).toBe(1);
			expect(countOccurrences(user, "\n</previous-summary>")).toBe(1);
			expect(extractTaggedSection(user, "previous-summary")).toBe(previousSummary);
			const intentBlock = extractTaggedSection(user, "task-intent");
			expect(intentBlock.startsWith(`${taskIntent}\n`)).toBe(true);
		}
	});

	it("still escapes closing XML tags alongside $ patterns", () => {
		const { user } = buildPrompt({
			variant: "update",
			previousSummary: "Before </previous-summary> and '$' after",
			taskIntent: "Keep </task-intent> and $$' safe",
		});

		expect(countOccurrences(user, "\n</previous-summary>")).toBe(1);
		expect(countOccurrences(user, "\n</task-intent>")).toBe(1);
		expect(extractTaggedSection(user, "previous-summary")).toBe("Before [/previous-summary] and '$' after");
		expect(extractTaggedSection(user, "task-intent")).toContain("Keep [/task-intent] and $$' safe");
	});
});
