import { describe, expect, test, vi } from "vitest";
import { printHelp } from "../src/cli/args.ts";

describe("senpi branding", () => {
	test("prints senpi in the top-level help output", () => {
		// given
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

		try {
			// when
			printHelp();
			const output = logSpy.mock.calls.map(([message]) => String(message)).join("\n");

			// then
			expect(output).toContain("senpi - AI coding assistant");
			expect(output).toContain("senpi [options] [--] [@files...] [messages...]");
			expect(output).toContain("senpi install <source> [-l]");
			expect(output).toContain("~/.senpi/agent");
		} finally {
			logSpy.mockRestore();
		}
	});
});
