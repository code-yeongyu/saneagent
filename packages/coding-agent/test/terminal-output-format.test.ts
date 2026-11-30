import { describe, expect, it } from "vitest";
import {
	formatTerminalToolOutput,
	sanitizeTerminalOutput,
	splitModelOnlyNotices,
	TERMINAL_TOOL_MAX_BYTES,
	TERMINAL_TOOL_MAX_LINES,
} from "../src/core/extensions/builtin/terminal/output-format.ts";

/**
 * The PTY-backed bash tools return raw terminal streams. Before the output
 * reaches the model it must be (a) stripped of escape/control sequences and
 * carriage-return redraw frames, and (b) bounded to the same budget the core
 * bash tool enforces — a single `gh run view --log-failed` used to inject
 * ~1 MB of raw ANSI soup into the context and force emergency compactions.
 */

describe("sanitizeTerminalOutput", () => {
	it.each([
		["passes plain text through unchanged", "hello world\nsecond line", "hello world\nsecond line"],
		["strips CSI color sequences", "\x1b[1m\x1b[31mred bold\x1b[0m plain", "red bold plain"],
		["strips CSI dim/bold sequences around a prompt", "\x1b[2m$\x1b[0m \x1b[1mls\x1b[0m", "$ ls"],
		["strips private mode and keypad escapes", "\x1b[?1h\x1b=\r\nok\x1b[?1l\x1b>", "\nok"],
		["strips OSC hyperlinks", "\x1b]8;;https://example.com\x07link\x1b]8;;\x07", "link"],
		["strips OSC title/query sequences", "\x1b]11;?\x1b\\done", "done"],
		["normalizes CRLF newlines to LF", "one\r\ntwo\r\nthree", "one\ntwo\nthree"],
		[
			"collapses carriage-return spinner frames to the final frame",
			"\r\x1b[K\x1b[36m⣾\x1b[0m\r\x1b[K\x1b[36m⣽\x1b[0m\r\x1b[K\x1b[36m⣻\x1b[0m done",
			"⣻ done",
		],
		["keeps the tail of a longer line when a shorter redraw overwrites it", "abcdef\rXY", "XYcdef"],
		[
			"applies carriage returns per line independently",
			"first-aaa\rfirst-b\nsecond-ccc\rsecond-d",
			"first-baa\nsecond-dcc",
		],
		["handles backspace overwrites", "abc\x08\x08XY", "aXY"],
		["strips remaining C0 control characters but keeps tabs", "a\x00b\x07c\td", "abc\td"],
	])("%s", (_case, input, expected) => {
		expect(sanitizeTerminalOutput(input)).toBe(expected);
	});
});

describe("formatTerminalToolOutput", () => {
	it("returns sanitized output untouched when within budget", () => {
		const result = formatTerminalToolOutput("\x1b[32mok\x1b[0m\n");
		expect(result.truncated).toBe(false);
		expect(result.text).toBe("ok");
	});

	it("keeps the tail of over-line-budget output with a marker", () => {
		const lines = Array.from({ length: TERMINAL_TOOL_MAX_LINES + 500 }, (_, i) => `line-${i}`);
		const result = formatTerminalToolOutput(lines.join("\n"));
		expect(result.truncated).toBe(true);
		expect(result.text).toContain(`line-${TERMINAL_TOOL_MAX_LINES + 499}`);
		expect(result.text).not.toContain("line-0");
		expect(result.text).toContain("Showing lines");
		expect(result.text).toContain("earlier output dropped");
	});

	it("keeps over-byte-budget output within the byte limit", () => {
		const result = formatTerminalToolOutput("x".repeat(TERMINAL_TOOL_MAX_BYTES * 4));
		expect(result.truncated).toBe(true);
		expect(Buffer.byteLength(result.text, "utf-8")).toBeLessThanOrEqual(TERMINAL_TOOL_MAX_BYTES + 512);
	});

	it("sanitizes before truncating so escape bytes cannot starve the budget", () => {
		// 60k chars of spinner frames must collapse to nearly nothing rather than
		// filling the byte budget with redraw garbage.
		const frame = "\r\x1b[K\x1b[36m⣾\x1b[0m";
		const result = formatTerminalToolOutput(`${frame.repeat(3000)}\r\x1b[K\x1b[32m✓\x1b[0m finished`);
		expect(result.truncated).toBe(false);
		expect(result.text).toBe("✓ finished");
	});
});

describe("model-only truncation marker", () => {
	const join = (parts: { text: string }[]) => parts.map((part) => part.text).join("\n");

	it("keeps the marker out of the body and reports it separately", () => {
		const lines = Array.from({ length: TERMINAL_TOOL_MAX_LINES + 10 }, (_, i) => `line-${i}`);
		const result = formatTerminalToolOutput(lines.join("\n"));
		expect(result.marker).toContain("earlier output dropped");
		expect(result.body).not.toContain("earlier output dropped");
		expect(result.text).toBe(`${result.body}\n\n${result.marker}`);
	});

	it("splits a trailing marker into a model-only part whose join is byte-identical", () => {
		const text = "out-a\nout-b\n\n[Showing lines 3-4 of 4; earlier output dropped]";
		const parts = splitModelOnlyNotices(text, ["[Showing lines 3-4 of 4; earlier output dropped]"]);
		expect(parts).toEqual([
			{ type: "text", text: "out-a\nout-b\n" },
			{ type: "text", text: "[Showing lines 3-4 of 4; earlier output dropped]", audience: "model" },
		]);
		expect(join(parts)).toBe(text);
	});

	it("splits a leading drop notice and a trailing marker around the visible body", () => {
		const text = "status\n[12 earlier chars dropped]\nbody\n\n[Showing lines 1-2 of 9; earlier output dropped]";
		const parts = splitModelOnlyNotices(text, [
			"[12 earlier chars dropped]",
			"[Showing lines 1-2 of 9; earlier output dropped]",
		]);
		expect(parts.map((part) => ("audience" in part ? "model" : "visible"))).toEqual([
			"visible",
			"model",
			"visible",
			"model",
		]);
		expect(join(parts)).toBe(text);
	});

	it("leaves text whole when no marker applies", () => {
		expect(splitModelOnlyNotices("plain output", [undefined])).toEqual([{ type: "text", text: "plain output" }]);
		expect(splitModelOnlyNotices("inline [marker] text", ["[marker]"])).toEqual([
			{ type: "text", text: "inline [marker] text" },
		]);
	});
});
