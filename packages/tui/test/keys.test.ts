/**
 * Tests for keyboard input handling
 */

import assert from "node:assert";
import { describe, it } from "node:test";
import {
	decodeKittyPrintable,
	decodePrintableKey,
	Key,
	type KeyId,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "../src/keys.ts";

function withEnv(name: string, value: string | undefined, fn: () => void): void {
	const previous = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	try {
		fn();
	} finally {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	}
}

function withEnvVars(vars: Record<string, string | undefined>, fn: () => void): void {
	const entries = Object.entries(vars);
	const run = (index: number): void => {
		if (index >= entries.length) {
			fn();
			return;
		}
		const [name, value] = entries[index]!;
		withEnv(name, value, () => run(index + 1));
	};
	run(0);
}

type MatchRow = readonly [sequence: string, keyId: KeyId, expected: boolean];
type ParseRow = readonly [sequence: string, expected: string | undefined];

function describeMatchRows(kittyActive: boolean, rows: readonly MatchRow[]): void {
	for (const [sequence, keyId, expected] of rows) {
		it(`${expected ? "matches" : "does not match"} ${keyId} for ${JSON.stringify(sequence)}`, () => {
			setKittyProtocolActive(kittyActive);
			try {
				assert.strictEqual(matchesKey(sequence, keyId), expected);
			} finally {
				setKittyProtocolActive(false);
			}
		});
	}
}

function describeParseRows(kittyActive: boolean, rows: readonly ParseRow[]): void {
	for (const [sequence, expected] of rows) {
		it(`parses ${JSON.stringify(sequence)} as ${String(expected)}`, () => {
			setKittyProtocolActive(kittyActive);
			try {
				assert.strictEqual(parseKey(sequence), expected);
			} finally {
				setKittyProtocolActive(false);
			}
		});
	}
}

describe("matchesKey", () => {
	describe("Kitty protocol with alternate keys (non-Latin layouts)", () => {
		// Kitty flag 4 (report alternate keys) sends CSI codepoint:shifted:base ; modifier:event u,
		// where base is the key on the standard PC-101 layout (Cyrillic с=1089, в=1074, я=1103, з=1079).
		describeMatchRows(true, [
			["\x1b[1089::99;5u", "ctrl+c", true],
			["\x1b[1074::100;5u", "ctrl+d", true],
			["\x1b[1103::122;5u", "ctrl+z", true],
			["\x1b[1079::112;6u", "ctrl+shift+p", true],
			// Direct codepoint when the terminal does not report a base layout key
			["\x1b[99;5u", "ctrl+c", true],
			// Shifted key, event type (release), and the full shifted:base;modifier:event form
			["\x1b[99:67:99;2u", "shift+c", true],
			["\x1b[1089::99;5:3u", "ctrl+c", true],
			["\x1b[1089:1057:99;6:2u", "ctrl+shift+c", true],
			// Latin letters and symbols prefer the codepoint over a differing base layout (Dvorak)
			["\x1b[107::118;5u", "ctrl+k", true],
			["\x1b[107::118;5u", "ctrl+v", false],
			["\x1b[47::91;5u", "ctrl+/", true],
			["\x1b[47::91;5u", "ctrl+[", false],
			// The base layout key never matches a different key or modifier set
			["\x1b[1089::99;5u", "ctrl+d", false],
			["\x1b[1089::99;5u", "ctrl+shift+c", false],
			["\x1b[69;2u", "shift+e", true],
			// Linefeed is shift+enter while the Kitty protocol is active
			["\n", "shift+enter", true],
			["\n", "enter", false],
		]);

		it("should match super-modified Kitty bindings, including combined modifiers", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[107;9u", "super+k"), true);
			assert.strictEqual(matchesKey("\x1b[13;9u", "super+enter"), true);
			assert.strictEqual(matchesKey("\x1b[107;13u", Key.ctrlSuper("k")), true);
			assert.strictEqual(matchesKey("\x1b[107;13u", "ctrl+super+k"), true);
			assert.strictEqual(matchesKey("\x1b[107;14u", "ctrl+shift+super+k"), true);
			assert.strictEqual(matchesKey("\x1b[107;13u", "super+k"), false);
			assert.strictEqual(parseKey("\x1b[107;9u"), "super+k");
			assert.strictEqual(parseKey("\x1b[13;9u"), "super+enter");
			assert.strictEqual(parseKey("\x1b[107;13u"), "ctrl+super+k");
			assert.strictEqual(parseKey("\x1b[107;14u"), "shift+ctrl+super+k");
			setKittyProtocolActive(false);
		});

		it("should match digit bindings via Kitty CSI-u", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[49u", "1"), true);
			assert.strictEqual(matchesKey("\x1b[49;5u", "ctrl+1"), true);
			assert.strictEqual(matchesKey("\x1b[49;5u", "ctrl+2"), false);
			assert.strictEqual(parseKey("\x1b[49u"), "1");
			assert.strictEqual(parseKey("\x1b[49;5u"), "ctrl+1");
			setKittyProtocolActive(false);
		});

		it("should match modified Enter bindings via Kitty CSI-u", () => {
			const givenShiftEnter = "\x1b[13;2u";
			const givenCtrlEnter = "\x1b[13;5u";
			const givenAltEnter = "\x1b[13;3u";

			setKittyProtocolActive(false);
			const whenShiftEnterMatches = matchesKey(givenShiftEnter, "shift+enter");
			const whenCtrlEnterMatches = matchesKey(givenCtrlEnter, "ctrl+enter");
			const whenAltEnterMatches = matchesKey(givenAltEnter, "alt+enter");
			const whenPlainEnterMatches = matchesKey(givenShiftEnter, "enter");

			assert.strictEqual(whenShiftEnterMatches, true);
			assert.strictEqual(whenCtrlEnterMatches, true);
			assert.strictEqual(whenAltEnterMatches, true);
			assert.strictEqual(whenPlainEnterMatches, false);
			assert.strictEqual(parseKey(givenShiftEnter), "shift+enter");
			assert.strictEqual(parseKey(givenCtrlEnter), "ctrl+enter");
			assert.strictEqual(parseKey(givenAltEnter), "alt+enter");
		});

		it("should normalize Kitty keypad functional keys to logical digits, symbols, and navigation", () => {
			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b[57400u", "1"), true);
			assert.strictEqual(matchesKey("\x1b[57410u", "/"), true);
			assert.strictEqual(matchesKey("\x1b[57417u", "left"), true);
			assert.strictEqual(matchesKey("\x1b[57426u", "delete"), true);
			assert.strictEqual(parseKey("\x1b[57399u"), "0");
			assert.strictEqual(parseKey("\x1b[57409u"), ".");
			assert.strictEqual(parseKey("\x1b[57413u"), "+");
			assert.strictEqual(parseKey("\x1b[57416u"), ",");
			assert.strictEqual(parseKey("\x1b[57417u"), "left");
			assert.strictEqual(parseKey("\x1b[57418u"), "right");
			assert.strictEqual(parseKey("\x1b[57419u"), "up");
			assert.strictEqual(parseKey("\x1b[57420u"), "down");
			assert.strictEqual(parseKey("\x1b[57421u"), "pageUp");
			assert.strictEqual(parseKey("\x1b[57422u"), "pageDown");
			assert.strictEqual(parseKey("\x1b[57423u"), "home");
			assert.strictEqual(parseKey("\x1b[57424u"), "end");
			assert.strictEqual(parseKey("\x1b[57425u"), "insert");
			assert.strictEqual(parseKey("\x1b[57426u"), "delete");
			setKittyProtocolActive(false);
		});
	});

	describe("modifyOtherKeys matching", () => {
		describeMatchRows(false, [
			["\x1b[27;5;99~", "ctrl+c", true],
			["\x1b[27;5;100~", "ctrl+d", true],
			["\x1b[27;5;122~", "ctrl+z", true],
			["\x1b[27;5;13~", "ctrl+enter", true],
			["\x1b[27;2;13~", "shift+enter", true],
			["\x1b[27;3;13~", "alt+enter", true],
			["\x1b[27;2;9~", "shift+tab", true],
			["\x1b[27;5;9~", "ctrl+tab", true],
			["\x1b[27;3;9~", "alt+tab", true],
			["\x1b[27;1;127~", "backspace", true],
			["\x1b[27;5;127~", "ctrl+backspace", true],
			["\x1b[27;3;127~", "alt+backspace", true],
			["\x1b[27;1;27~", "escape", true],
			["\x1b[27;1;32~", "space", true],
			["\x1b[27;5;32~", "ctrl+space", true],
			["\x1b[27;5;47~", "ctrl+/", true],
			["\x1b[27;5;49~", "ctrl+1", true],
			["\x1b[27;2;49~", "shift+1", true],
			["\x1b[27;2;69~", "shift+e", true],
			["\x1b[27;6;69~", "ctrl+shift+e", true],
			// Ctrl+Alt+letter via CSI-u while Kitty is inactive, and via modifyOtherKeys
			["\x1b[104;7u", "ctrl+alt+h", true],
			["\x1b[27;7;104~", "ctrl+alt+h", true],
		]);
		describeParseRows(false, [
			["\x1b[27;5;99~", "ctrl+c"],
			["\x1b[27;5;100~", "ctrl+d"],
			["\x1b[27;5;122~", "ctrl+z"],
			["\x1b[27;5;13~", "ctrl+enter"],
			["\x1b[27;2;13~", "shift+enter"],
			["\x1b[27;3;13~", "alt+enter"],
			["\x1b[27;2;9~", "shift+tab"],
			["\x1b[27;5;9~", "ctrl+tab"],
			["\x1b[27;3;9~", "alt+tab"],
			["\x1b[27;1;127~", "backspace"],
			["\x1b[27;5;127~", "ctrl+backspace"],
			["\x1b[27;3;127~", "alt+backspace"],
			["\x1b[27;1;27~", "escape"],
			["\x1b[27;1;32~", "space"],
			["\x1b[27;5;32~", "ctrl+space"],
			["\x1b[27;5;47~", "ctrl+/"],
			["\x1b[27;5;49~", "ctrl+1"],
			["\x1b[27;2;49~", "shift+1"],
			["\x1b[27;2;69~", "shift+e"],
			["\x1b[27;6;69~", "shift+ctrl+e"],
			["\x1b[104;7u", "ctrl+alt+h"],
			["\x1b[27;7;104~", "ctrl+alt+h"],
		]);
	});

	describe("Legacy key matching", () => {
		describeMatchRows(false, [
			// Legacy control bytes: Ctrl+c is ETX (3), Ctrl+d is EOT (4)
			["\x03", "ctrl+c", true],
			["\x04", "ctrl+d", true],
			["\x1b", "escape", true],
			["\n", "enter", true],
			["\x00", "ctrl+space", true],
			["1", "1", true],
			["\x1b[A", "up", true],
			["\x1b[B", "down", true],
			["\x1b[C", "right", true],
			["\x1b[D", "left", true],
			["\x1bOA", "up", true],
			["\x1bOB", "down", true],
			["\x1bOC", "right", true],
			["\x1bOD", "left", true],
			["\x1bOH", "home", true],
			["\x1bOF", "end", true],
			["\x1b[1;5H", "ctrl+home", true],
			["\x1b[1;5F", "ctrl+end", true],
			["\x1b[5;5~", "ctrl+pageUp", true],
			["\x1b[6;5~", "ctrl+pageDown", true],
			["\x1bOP", "f1", true],
			["\x1b[24~", "f12", true],
			["\x1b[E", "clear", true],
			["\x1bp", "alt+up", true],
			["\x1bp", "up", false],
			// rxvt modifier sequences
			["\x1b[a", "shift+up", true],
			["\x1bOa", "ctrl+up", true],
			["\x1b[2$", "shift+insert", true],
			["\x1b[2^", "ctrl+insert", true],
			["\x1b[7$", "shift+home", true],
		]);

		it("should match legacy Ctrl+symbol", () => {
			setKittyProtocolActive(false);
			// Ctrl+\ sends ASCII 28 (File Separator) in legacy terminals
			assert.strictEqual(matchesKey("\x1c", "ctrl+\\"), true);
			assert.strictEqual(parseKey("\x1c"), "ctrl+\\");
			// Ctrl+] sends ASCII 29 (Group Separator) in legacy terminals
			assert.strictEqual(matchesKey("\x1d", "ctrl+]"), true);
			assert.strictEqual(parseKey("\x1d"), "ctrl+]");
			// Ctrl+_ sends ASCII 31 (Unit Separator) in legacy terminals
			// Ctrl+- is on the same physical key on US keyboards
			assert.strictEqual(matchesKey("\x1f", "ctrl+_"), true);
			assert.strictEqual(matchesKey("\x1f", "ctrl+-"), true);
			assert.strictEqual(parseKey("\x1f"), "ctrl+-");
		});

		it("should match legacy Ctrl+Alt+symbol", () => {
			setKittyProtocolActive(false);
			// Ctrl+Alt+[ sends ESC followed by ESC (Ctrl+[ = ESC)
			assert.strictEqual(matchesKey("\x1b\x1b", "ctrl+alt+["), true);
			assert.strictEqual(parseKey("\x1b\x1b"), "ctrl+alt+[");
			// Ctrl+Alt+\ sends ESC followed by ASCII 28
			assert.strictEqual(matchesKey("\x1b\x1c", "ctrl+alt+\\"), true);
			assert.strictEqual(parseKey("\x1b\x1c"), "ctrl+alt+\\");
			// Ctrl+Alt+] sends ESC followed by ASCII 29
			assert.strictEqual(matchesKey("\x1b\x1d", "ctrl+alt+]"), true);
			assert.strictEqual(parseKey("\x1b\x1d"), "ctrl+alt+]");
			// Ctrl+_ sends ASCII 31 (Unit Separator) in legacy terminals
			// Ctrl+- is on the same physical key on US keyboards
			assert.strictEqual(matchesKey("\x1b\x1f", "ctrl+alt+_"), true);
			assert.strictEqual(matchesKey("\x1b\x1f", "ctrl+alt+-"), true);
			assert.strictEqual(parseKey("\x1b\x1f"), "ctrl+alt+-");
		});

		it("should treat raw 0x08 as plain backspace outside Windows Terminal", () => {
			setKittyProtocolActive(false);
			withEnv("WT_SESSION", undefined, () => {
				assert.strictEqual(matchesKey("\x7f", "backspace"), true);
				assert.strictEqual(matchesKey("\x7f", "ctrl+backspace"), false);
				assert.strictEqual(parseKey("\x7f"), "backspace");
				assert.strictEqual(matchesKey("\x08", "backspace"), true);
				assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), false);
				assert.strictEqual(parseKey("\x08"), "backspace");
				assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
			});
		});

		it("should treat raw 0x08 as ctrl+backspace in local Windows Terminal", () => {
			setKittyProtocolActive(false);
			withEnvVars(
				{
					WT_SESSION: "test-session",
					SSH_CONNECTION: undefined,
					SSH_CLIENT: undefined,
					SSH_TTY: undefined,
				},
				() => {
					assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), true);
					assert.strictEqual(matchesKey("\x08", "backspace"), false);
					assert.strictEqual(parseKey("\x08"), "ctrl+backspace");
					assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
				},
			);
		});

		it("should treat raw 0x08 as plain backspace in Windows Terminal over SSH", () => {
			setKittyProtocolActive(false);
			withEnvVars(
				{
					WT_SESSION: "test-session",
					SSH_CONNECTION: "1 2 3 4",
					SSH_CLIENT: "1 2 3",
					SSH_TTY: "/dev/pts/1",
				},
				() => {
					assert.strictEqual(matchesKey("\x08", "ctrl+backspace"), false);
					assert.strictEqual(matchesKey("\x08", "backspace"), true);
					assert.strictEqual(parseKey("\x08"), "backspace");
					assert.strictEqual(matchesKey("\x08", "ctrl+h"), true);
				},
			);
		});

		it("should parse legacy alt-prefixed sequences when kitty inactive", () => {
			setKittyProtocolActive(false);
			assert.strictEqual(matchesKey("\x1b ", "alt+space"), true);
			assert.strictEqual(parseKey("\x1b "), "alt+space");
			assert.strictEqual(matchesKey("\x1b\b", "alt+backspace"), true);
			assert.strictEqual(parseKey("\x1b\b"), "alt+backspace");
			assert.strictEqual(matchesKey("\x1b\x03", "ctrl+alt+c"), true);
			assert.strictEqual(parseKey("\x1b\x03"), "ctrl+alt+c");
			assert.strictEqual(matchesKey("\x1bB", "alt+left"), true);
			assert.strictEqual(parseKey("\x1bB"), "alt+left");
			assert.strictEqual(matchesKey("\x1bF", "alt+right"), true);
			assert.strictEqual(parseKey("\x1bF"), "alt+right");
			assert.strictEqual(matchesKey("\x1ba", "alt+a"), true);
			assert.strictEqual(parseKey("\x1ba"), "alt+a");
			assert.strictEqual(matchesKey("\x1b1", "alt+1"), true);
			assert.strictEqual(parseKey("\x1b1"), "alt+1");
			assert.strictEqual(matchesKey("\x1b,", "alt+,"), true);
			assert.strictEqual(parseKey("\x1b,"), "alt+,");
			assert.strictEqual(matchesKey("\x1b.", "alt+."), true);
			assert.strictEqual(parseKey("\x1b."), "alt+.");
			assert.strictEqual(matchesKey("\x1by", "alt+y"), true);
			assert.strictEqual(parseKey("\x1by"), "alt+y");
			assert.strictEqual(matchesKey("\x1bz", "alt+z"), true);
			assert.strictEqual(parseKey("\x1bz"), "alt+z");

			setKittyProtocolActive(true);
			assert.strictEqual(matchesKey("\x1b ", "alt+space"), false);
			assert.strictEqual(parseKey("\x1b "), undefined);
			assert.strictEqual(matchesKey("\x1b\b", "alt+backspace"), true);
			assert.strictEqual(parseKey("\x1b\b"), "alt+backspace");
			assert.strictEqual(matchesKey("\x1b\x03", "ctrl+alt+c"), false);
			assert.strictEqual(parseKey("\x1b\x03"), undefined);
			assert.strictEqual(matchesKey("\x1bB", "alt+left"), false);
			assert.strictEqual(parseKey("\x1bB"), undefined);
			assert.strictEqual(matchesKey("\x1bF", "alt+right"), false);
			assert.strictEqual(parseKey("\x1bF"), undefined);
			assert.strictEqual(matchesKey("\x1ba", "alt+a"), true);
			assert.strictEqual(parseKey("\x1ba"), "alt+a");
			assert.strictEqual(matchesKey("\x1b1", "alt+1"), true);
			assert.strictEqual(parseKey("\x1b1"), "alt+1");
			assert.strictEqual(matchesKey("\x1b,", "alt+,"), true);
			assert.strictEqual(parseKey("\x1b,"), "alt+,");
			assert.strictEqual(matchesKey("\x1b.", "alt+."), true);
			assert.strictEqual(parseKey("\x1b."), "alt+.");
			assert.strictEqual(matchesKey("\x1by", "alt+y"), true);
			assert.strictEqual(parseKey("\x1by"), "alt+y");
			setKittyProtocolActive(false);
		});
	});
});

describe("decodeKittyPrintable", () => {
	it("should decode Kitty keypad functional keys to printable characters", () => {
		assert.strictEqual(decodeKittyPrintable("\x1b[57399u"), "0");
		assert.strictEqual(decodeKittyPrintable("\x1b[57400u"), "1");
		assert.strictEqual(decodeKittyPrintable("\x1b[57409u"), ".");
		assert.strictEqual(decodeKittyPrintable("\x1b[57410u"), "/");
		assert.strictEqual(decodeKittyPrintable("\x1b[57411u"), "*");
		assert.strictEqual(decodeKittyPrintable("\x1b[57412u"), "-");
		assert.strictEqual(decodeKittyPrintable("\x1b[57413u"), "+");
		assert.strictEqual(decodeKittyPrintable("\x1b[57415u"), "=");
		assert.strictEqual(decodeKittyPrintable("\x1b[57416u"), ",");
		assert.strictEqual(decodeKittyPrintable("\x1b[57417u"), undefined);
	});
});

describe("decodePrintableKey", () => {
	it("should decode printable xterm modifyOtherKeys sequences", () => {
		assert.strictEqual(decodePrintableKey("\x1b[27;2;69~"), "E");
		assert.strictEqual(decodePrintableKey("\x1b[27;2;196~"), "Ä");
		assert.strictEqual(decodePrintableKey("\x1b[27;2;32~"), " ");
		assert.strictEqual(decodePrintableKey("\x1b[27;2;13~"), undefined);
		assert.strictEqual(decodePrintableKey("\x1b[27;6;69~"), undefined);
	});
});

describe("parseKey", () => {
	describe("Kitty protocol with alternate keys", () => {
		describeParseRows(true, [
			// Cyrillic ctrl+с with base layout 'c' reports the Latin key name
			["\x1b[1089::99;5u", "ctrl+c"],
			// Dvorak: Latin letters and symbols prefer the codepoint over the base layout
			["\x1b[107::118;5u", "ctrl+k"],
			["\x1b[47::91;5u", "ctrl+/"],
			["\x1b[99;5u", "ctrl+c"],
			["\x1b[69;2u", "shift+e"],
			// Unsupported modifiers are ignored
			["\x1b[99;17u", undefined],
			["\n", "shift+enter"],
		]);
	});

	describe("Legacy key parsing", () => {
		describeParseRows(false, [
			["\x03", "ctrl+c"],
			["\x04", "ctrl+d"],
			["\x1b", "escape"],
			["\t", "tab"],
			["\r", "enter"],
			["\n", "enter"],
			["\x00", "ctrl+space"],
			[" ", "space"],
			["1", "1"],
			["\x1b[A", "up"],
			["\x1b[B", "down"],
			["\x1b[C", "right"],
			["\x1b[D", "left"],
			["\x1bOA", "up"],
			["\x1bOB", "down"],
			["\x1bOC", "right"],
			["\x1bOD", "left"],
			["\x1bOH", "home"],
			["\x1bOF", "end"],
			["\x1b[1;5H", "ctrl+home"],
			["\x1b[1;5F", "ctrl+end"],
			["\x1b[5;5~", "ctrl+pageUp"],
			["\x1b[6;5~", "ctrl+pageDown"],
			["\x1bOP", "f1"],
			["\x1b[24~", "f12"],
			["\x1b[E", "clear"],
			["\x1b[2^", "ctrl+insert"],
			["\x1bp", "alt+up"],
			["\x1b[[5~", "pageUp"],
		]);
	});
});
