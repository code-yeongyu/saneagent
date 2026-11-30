import { describe, expect, it } from "vitest";
import { sanitizeBinaryOutput } from "../src/utils/shell.ts";

describe("sanitizeBinaryOutput", () => {
	it.each([
		["returns clean ASCII output unchanged", "line one\nline two\tok", "line one\nline two\tok"],
		["removes disallowed controls while keeping tab and newlines", "a\x00b\tc\nd\re\x07f", "ab\tc\nd\ref"],
		[
			"removes unicode format characters that break width calculation",
			"before\ufff9hidden\ufffbafter",
			"beforehiddenafter",
		],
	])("%s", (_case, output, sanitized) => {
		expect(sanitizeBinaryOutput(output)).toBe(sanitized);
	});
});
