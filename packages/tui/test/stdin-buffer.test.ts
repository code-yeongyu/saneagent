/**
 * Tests for StdinBuffer
 *
 * Based on code from OpenTUI (https://github.com/anomalyco/opentui)
 * MIT License - Copyright (c) 2025 opentui
 */

import assert from "node:assert";
import { once } from "node:events";
import { beforeEach as nodeBeforeEach, describe as nodeDescribe, it as nodeIt } from "node:test";
import { beforeEach as vitestBeforeEach, describe as vitestDescribe, it as vitestIt } from "vitest";
import { matchesKey } from "../src/keys.ts";
import { StdinBuffer } from "../src/stdin-buffer.ts";

const isVitest = process.env.VITEST === "true";
type TestCallback = () => void | Promise<void>;

function beforeEach(fn: TestCallback): void {
	if (isVitest) {
		vitestBeforeEach(fn);
		return;
	}
	nodeBeforeEach(fn);
}

function describe(name: string, fn: TestCallback): void {
	if (isVitest) {
		vitestDescribe(name, fn);
		return;
	}
	nodeDescribe(name, fn);
}

function it(name: string, fn: TestCallback): void {
	if (isVitest) {
		vitestIt(name, fn);
		return;
	}
	nodeIt(name, fn);
}

describe("StdinBuffer", () => {
	let buffer: StdinBuffer;
	let emittedSequences: string[];

	beforeEach(() => {
		buffer = new StdinBuffer({ timeout: 10 });

		// Collect emitted sequences
		emittedSequences = [];
		buffer.on("data", (sequence) => {
			emittedSequences.push(sequence);
		});
	});

	// Helper to process data through the buffer
	function processInput(data: string | Buffer): void {
		buffer.process(data);
	}

	// Helper to wait for async operations
	async function wait(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	describe("Single-chunk framing", () => {
		// One chunk in, the emitted sequences out: pass-through, splitting, and Kitty duplicate dropping.
		const cases: ReadonlyArray<readonly [name: string, input: string, expected: readonly string[]]> = [
			["regular character", "a", ["a"]],
			["multiple regular characters", "abc", ["a", "b", "c"]],
			["unicode characters", "hello 世界", ["h", "e", "l", "l", "o", " ", "世", "界"]],
			["complete SGR mouse sequence", "\x1b[<35;20;5m", ["\x1b[<35;20;5m"]],
			["complete arrow key sequence", "\x1b[A", ["\x1b[A"]],
			["complete function key sequence", "\x1b[11~", ["\x1b[11~"]],
			["meta key sequence", "\x1ba", ["\x1ba"]],
			["SS3 sequence", "\x1bOA", ["\x1bOA"]],
			["characters followed by an escape sequence", "abc\x1b[A", ["a", "b", "c", "\x1b[A"]],
			["escape sequence followed by characters", "\x1b[Aabc", ["\x1b[A", "a", "b", "c"]],
			["multiple complete sequences", "\x1b[A\x1b[B\x1b[C", ["\x1b[A", "\x1b[B", "\x1b[C"]],
			["Kitty CSI u press", "\x1b[97u", ["\x1b[97u"]],
			["Kitty CSI u release", "\x1b[97;1:3u", ["\x1b[97;1:3u"]],
			["batched Kitty press and release (common over SSH)", "\x1b[97u\x1b[97;1:3u", ["\x1b[97u", "\x1b[97;1:3u"]],
			[
				"multiple batched Kitty events",
				"\x1b[97u\x1b[97;1:3u\x1b[98u\x1b[98;1:3u",
				["\x1b[97u", "\x1b[97;1:3u", "\x1b[98u", "\x1b[98;1:3u"],
			],
			[
				"rapid Kitty typing with interleaved releases",
				"\x1b[104u\x1b[104;1:3u\x1b[105u\x1b[105;1:3u",
				["\x1b[104u", "\x1b[104;1:3u", "\x1b[105u", "\x1b[105;1:3u"],
			],
			["Kitty arrow key with event type", "\x1b[1;1:1A", ["\x1b[1;1:1A"]],
			["Kitty functional key with event type", "\x1b[3;1:3~", ["\x1b[3;1:3~"]],
			[
				"ESC+ESC+CSI split into ESC and the CSI (WezTerm Escape key regression)",
				"\x1b\x1b[27;129:3u",
				["\x1b", "\x1b[27;129:3u"],
			],
			["ESC+ESC+CSI with no modifier split into ESC and the CSI", "\x1b\x1b[27;1:3u", ["\x1b", "\x1b[27;1:3u"]],
			["ESC+ESC not followed by a new escape kept as one sequence", "\x1b\x1b", ["\x1b\x1b"]],
			["plain character before a Kitty release", "a\x1b[97;1:3u", ["a", "\x1b[97;1:3u"]],
			["raw duplicate after a matching Kitty printable dropped", "\x1b[224uà", ["\x1b[224u"]],
			["non-matching character after a Kitty printable kept", "\x1b[97ub", ["\x1b[97u", "b"]],
			["raw character after a modified Kitty printable kept", "\x1b[64;3u@", ["\x1b[64;3u", "@"]],
			["SGR mouse press", "\x1b[<0;10;5M", ["\x1b[<0;10;5M"]],
			["SGR mouse release", "\x1b[<0;10;5m", ["\x1b[<0;10;5m"]],
			[
				"multiple SGR mouse events",
				"\x1b[<35;1;1m\x1b[<35;2;2m\x1b[<35;3;3m",
				["\x1b[<35;1;1m", "\x1b[<35;2;2m", "\x1b[<35;3;3m"],
			],
			["old-style mouse sequence (ESC[M + 3 bytes)", "\x1b[M abc", ["\x1b[M ab", "c"]],
		];
		for (const [name, input, expected] of cases) {
			it(`frames ${name}`, () => {
				processInput(input);
				assert.deepStrictEqual(emittedSequences, expected);
			});
		}
	});

	describe("Partial Escape Sequences", () => {
		it("should buffer incomplete mouse SGR sequence", async () => {
			processInput("\x1b");
			assert.deepStrictEqual(emittedSequences, []);
			assert.strictEqual(buffer.getBuffer(), "\x1b");

			processInput("[<35");
			assert.deepStrictEqual(emittedSequences, []);
			assert.strictEqual(buffer.getBuffer(), "\x1b[<35");

			processInput(";20;5m");
			assert.deepStrictEqual(emittedSequences, ["\x1b[<35;20;5m"]);
			assert.strictEqual(buffer.getBuffer(), "");
		});

		it("should buffer incomplete CSI sequence", () => {
			processInput("\x1b[");
			assert.deepStrictEqual(emittedSequences, []);

			processInput("1;");
			assert.deepStrictEqual(emittedSequences, []);

			processInput("5H");
			assert.deepStrictEqual(emittedSequences, ["\x1b[1;5H"]);
		});

		it("should buffer split across many chunks", () => {
			processInput("\x1b");
			processInput("[");
			processInput("<");
			processInput("3");
			processInput("5");
			processInput(";");
			processInput("2");
			processInput("0");
			processInput(";");
			processInput("5");
			processInput("m");

			assert.deepStrictEqual(emittedSequences, ["\x1b[<35;20;5m"]);
		});

		it("should flush an unowned incomplete CSI after timeout", async () => {
			const emitted = once(buffer, "data", { signal: AbortSignal.timeout(1000) });
			processInput("\x1b[35");
			assert.deepStrictEqual(emittedSequences, []);
			assert.deepStrictEqual(await emitted, ["\x1b[35"]);
		});

		it("should flush a lone ESC as Escape when CR arrives after the timeout", async () => {
			// Legacy-mode Alt+Enter is ESC + CR; when the terminal/transport splits
			// the bytes further apart than the timeout, ESC is flushed alone and the
			// host sees Escape (interrupt) instead of Alt+Enter. This locks in the
			// behavior so the configurable timeout in ProcessTerminal stays honest.
			buffer = new StdinBuffer({ timeout: 10, escapeTimeout: 10 });
			emittedSequences = [];
			buffer.on("data", (sequence) => {
				emittedSequences.push(sequence);
			});
			processInput("\x1b");
			await wait(20); // > 10ms configured escapeTimeout
			processInput("\r");

			assert.deepStrictEqual(emittedSequences, ["\x1b", "\r"]);
			assert.equal(matchesKey(emittedSequences[0] ?? "", "escape"), true);
		});

		it("should merge ESC + CR split across chunks within a larger timeout", async () => {
			buffer = new StdinBuffer({ escapeTimeout: 100 });
			emittedSequences = [];
			buffer.on("data", (sequence) => {
				emittedSequences.push(sequence);
			});

			processInput("\x1b");
			await wait(20); // > 10ms default escapeTimeout, < 100ms configured escapeTimeout
			processInput("\r");

			assert.deepStrictEqual(emittedSequences, ["\x1b\r"]);
			assert.equal(matchesKey(emittedSequences[0] ?? "", "alt+enter"), true);
		});

		it("does not apply the sequence timeout to a lone ESC", async () => {
			buffer = new StdinBuffer({ timeout: 100, escapeTimeout: 10 });
			emittedSequences = [];
			buffer.on("data", (sequence) => {
				emittedSequences.push(sequence);
			});

			processInput("\x1b");
			await wait(20);
			processInput("\r");

			assert.deepStrictEqual(emittedSequences, ["\x1b", "\r"]);
			assert.equal(matchesKey(emittedSequences[0] ?? "", "escape"), true);
		});

		it("keeps fragmented mouse sequences buffered across delayed chunks by default", async () => {
			const delayedBuffer = new StdinBuffer();
			const delayedSequences: string[] = [];
			delayedBuffer.on("data", (sequence) => delayedSequences.push(sequence));

			delayedBuffer.process("\x1b[");
			await wait(20);
			assert.deepStrictEqual(delayedSequences, []);
			delayedBuffer.process("<65;48;39M");
			assert.deepStrictEqual(delayedSequences, ["\x1b[<65;48;39M"]);
			delayedBuffer.destroy();
		});
	});

	describe("Escape window decided by arrival gaps (#3628)", () => {
		// Alt+<key> arrives as ESC + key. Terminals on WSL and multiplexer relays can
		// deliver the two bytes as separate reads; whether they merge into one
		// alt-key sequence must be decided by the observed arrival gap, not by
		// whether the flush timer callback happened to run first (a stalled event
		// loop can deliver timers late).
		let clockNow: number;
		let gapBuffer: StdinBuffer;
		let gapSequences: string[];

		beforeEach(() => {
			clockNow = 1_000;
			gapBuffer = new StdinBuffer({ escapeTimeout: 50, now: () => clockNow });
			gapSequences = [];
			gapBuffer.on("data", (sequence) => {
				gapSequences.push(sequence);
			});
		});

		it("merges ESC and a printable key arriving within the escape window", () => {
			gapBuffer.process("\x1b");
			clockNow += 30;
			gapBuffer.process("q");

			assert.deepStrictEqual(gapSequences, ["\x1bq"]);
			assert.equal(matchesKey(gapSequences[0] ?? "", "alt+q"), true);
		});

		it("releases a stale lone ESC when the next key arrives after the escape window", () => {
			gapBuffer.process("\x1b");
			clockNow += 100;
			gapBuffer.process("q");

			assert.deepStrictEqual(gapSequences, ["\x1b", "q"]);
			assert.equal(matchesKey(gapSequences[0] ?? "", "escape"), true);
		});

		it("keeps the default escape window at the standard 50ms for split Alt delivery", () => {
			const defaults = new StdinBuffer({ now: () => clockNow });
			const seen: string[] = [];
			defaults.on("data", (sequence) => {
				seen.push(sequence);
			});

			defaults.process("\x1b");
			clockNow += 30;
			defaults.process("q");

			assert.deepStrictEqual(seen, ["\x1bq"]);
			assert.equal(matchesKey(seen[0] ?? "", "alt+q"), true);
			defaults.destroy();
		});
	});

	describe("Mixed Content", () => {
		it("should handle partial sequence with preceding characters", () => {
			processInput("abc\x1b[<35");
			assert.deepStrictEqual(emittedSequences, ["a", "b", "c"]);
			assert.strictEqual(buffer.getBuffer(), "\x1b[<35");

			processInput(";20;5m");
			assert.deepStrictEqual(emittedSequences, ["a", "b", "c", "\x1b[<35;20;5m"]);
		});
	});

	describe("Kitty Keyboard Protocol", () => {
		it("should keep split tmux CSI-u Shift+Enter as one sequence", () => {
			const givenFirstChunk = "\x1b[13";
			const givenSecondChunk = ";2u";
			const thenCompleteSequence = "\x1b[13;2u";

			processInput(givenFirstChunk);
			assert.deepStrictEqual(emittedSequences, []);
			assert.strictEqual(buffer.getBuffer(), givenFirstChunk);

			processInput(givenSecondChunk);

			assert.deepStrictEqual(emittedSequences, [thenCompleteSequence]);
			assert.strictEqual(buffer.getBuffer(), "");
		});

		it("should drop raw duplicate character after matching Kitty printable sequence across chunks", () => {
			processInput("\x1b[64u");
			processInput("@");
			assert.deepStrictEqual(emittedSequences, ["\x1b[64u"]);
		});
	});

	describe("Mouse Events", () => {
		it("should handle split mouse events", () => {
			processInput("\x1b[<3");
			processInput("5;1");
			processInput("5;");
			processInput("10m");
			assert.deepStrictEqual(emittedSequences, ["\x1b[<35;15;10m"]);
		});

		it("should buffer incomplete old-style mouse sequence", () => {
			processInput("\x1b[M");
			assert.strictEqual(buffer.getBuffer(), "\x1b[M");

			processInput(" a");
			assert.strictEqual(buffer.getBuffer(), "\x1b[M a");

			processInput("b");
			assert.deepStrictEqual(emittedSequences, ["\x1b[M ab"]);
		});
	});

	describe("Edge Cases", () => {
		it("should handle empty input", () => {
			processInput("");
			// Empty string emits an empty data event
			assert.deepStrictEqual(emittedSequences, [""]);
		});

		it("should handle lone escape character with timeout", async () => {
			buffer = new StdinBuffer({ timeout: 10, escapeTimeout: 10 });
			emittedSequences = [];
			buffer.on("data", (sequence) => {
				emittedSequences.push(sequence);
			});
			processInput("\x1b");
			assert.deepStrictEqual(emittedSequences, []);

			// After the configured escape timeout, should emit
			await wait(15);
			assert.deepStrictEqual(emittedSequences, ["\x1b"]);
		});

		it("flushes a lone escape promptly with a configured short escape timeout", async () => {
			const defaultBuffer = new StdinBuffer({ escapeTimeout: 10 });
			const defaultSequences: string[] = [];
			defaultBuffer.on("data", (sequence) => defaultSequences.push(sequence));

			defaultBuffer.process("\x1b");
			await wait(20);
			assert.deepStrictEqual(defaultSequences, ["\x1b"]);
			defaultBuffer.destroy();
		});

		it("should handle lone escape character with explicit flush", () => {
			processInput("\x1b");
			assert.deepStrictEqual(emittedSequences, []);

			const flushed = buffer.flush();
			assert.deepStrictEqual(flushed, ["\x1b"]);
		});

		it("should handle buffer input", () => {
			processInput(Buffer.from("\x1b[A"));
			assert.deepStrictEqual(emittedSequences, ["\x1b[A"]);
		});

		it("should not emit an empty event when a Buffer chunk only contains a partial UTF-8 prefix", () => {
			processInput(Buffer.from([0xe4, 0xb8]));
			assert.deepStrictEqual(emittedSequences, []);
		});

		it("should handle very long sequences", () => {
			const longSeq = `\x1b[${"1;".repeat(50)}H`;
			processInput(longSeq);
			assert.deepStrictEqual(emittedSequences, [longSeq]);
		});
	});

	describe("Flush", () => {
		it("should retain owned mouse fragments on explicit flush (#1645)", () => {
			processInput("\x1b[<35");
			assert.deepStrictEqual(buffer.flush(), []);
			assert.strictEqual(buffer.getBuffer(), "\x1b[<35");
			processInput(";20;5M");
			assert.deepStrictEqual(emittedSequences, ["\x1b[<35;20;5M"]);
		});

		it("should return empty array if nothing to flush", () => {
			const flushed = buffer.flush();
			assert.deepStrictEqual(flushed, []);
		});

		it("should emit unowned flushed data via timeout", async () => {
			const emitted = once(buffer, "data", { signal: AbortSignal.timeout(1000) });
			processInput("\x1b[35");
			assert.deepStrictEqual(emittedSequences, []);
			assert.deepStrictEqual(await emitted, ["\x1b[35"]);
		});
	});

	describe("Clear", () => {
		it("should clear buffered content without emitting", () => {
			processInput("\x1b[<35");
			assert.strictEqual(buffer.getBuffer(), "\x1b[<35");

			buffer.clear();
			assert.strictEqual(buffer.getBuffer(), "");
			assert.deepStrictEqual(emittedSequences, []);
		});

		it("should reset incomplete UTF-8 bytes on clear", () => {
			processInput(Buffer.from([0xe4, 0xb8]));
			buffer.clear();
			processInput(Buffer.from([0xad]));

			assert.notStrictEqual(emittedSequences.join(""), "中");
		});
	});

	describe("Bracketed Paste", () => {
		let emittedPaste: string[] = [];

		beforeEach(() => {
			buffer = new StdinBuffer({ timeout: 10 });

			// Collect emitted sequences
			emittedSequences = [];
			buffer.on("data", (sequence) => {
				emittedSequences.push(sequence);
			});

			// Collect paste events
			emittedPaste = [];
			buffer.on("paste", (data) => {
				emittedPaste.push(data);
			});
		});

		it("should emit paste event for complete bracketed paste", () => {
			const pasteStart = "\x1b[200~";
			const pasteEnd = "\x1b[201~";
			const content = "hello world";

			processInput(pasteStart + content + pasteEnd);

			assert.deepStrictEqual(emittedPaste, ["hello world"]);
			assert.deepStrictEqual(emittedSequences, []); // No data events during paste
		});

		it("should handle paste arriving in chunks", () => {
			processInput("\x1b[200~");
			assert.deepStrictEqual(emittedPaste, []);

			processInput("hello ");
			assert.deepStrictEqual(emittedPaste, []);

			processInput("world\x1b[201~");
			assert.deepStrictEqual(emittedPaste, ["hello world"]);
			assert.deepStrictEqual(emittedSequences, []);
		});

		it("should handle paste with input before and after", () => {
			processInput("a");
			processInput("\x1b[200~pasted\x1b[201~");
			processInput("b");

			assert.deepStrictEqual(emittedSequences, ["a", "b"]);
			assert.deepStrictEqual(emittedPaste, ["pasted"]);
		});

		it("should handle paste with newlines", () => {
			processInput("\x1b[200~line1\nline2\nline3\x1b[201~");

			assert.deepStrictEqual(emittedPaste, ["line1\nline2\nline3"]);
			assert.deepStrictEqual(emittedSequences, []);
		});

		it("should handle paste with unicode", () => {
			processInput("\x1b[200~Hello 世界 🎉\x1b[201~");

			assert.deepStrictEqual(emittedPaste, ["Hello 世界 🎉"]);
			assert.deepStrictEqual(emittedSequences, []);
		});

		it("should reassemble CJK paste content and an end marker split across Buffer chunks", () => {
			const payload = Buffer.from("\x1b[200~中文\x1b[201~", "utf8");
			processInput(payload.subarray(0, 9));
			processInput(payload.subarray(9, payload.length - 3));
			processInput(payload.subarray(payload.length - 3));

			assert.deepStrictEqual(emittedPaste, ["中文"]);
			assert.ok(!emittedPaste.join("").includes("\uFFFD"));
		});

		it("should reassemble a CJK code point split across paste content Buffer chunks", () => {
			processInput("\x1b[200~");
			processInput(Buffer.from([0xe4, 0xb8]));
			processInput(Buffer.concat([Buffer.from([0xad]), Buffer.from("\x1b[201~")]));

			assert.deepStrictEqual(emittedPaste, ["中"]);
			assert.ok(!emittedPaste.join("").includes("\uFFFD"));
		});

		it("should terminate paste mode when the end marker is split across chunks", () => {
			processInput("\x1b[200~hello\x1b[20");
			processInput("1~a");

			assert.deepStrictEqual(emittedPaste, ["hello"]);
			assert.deepStrictEqual(emittedSequences, ["a"]);
		});
	});

	describe("Destroy", () => {
		it("should clear buffer on destroy", () => {
			processInput("\x1b[<35");
			assert.strictEqual(buffer.getBuffer(), "\x1b[<35");

			buffer.destroy();
			assert.strictEqual(buffer.getBuffer(), "");
		});

		it("should clear pending timeouts on destroy", async () => {
			processInput("\x1b[<35");
			buffer.destroy();

			// Wait longer than timeout
			await wait(15);

			// Should not have emitted anything
			assert.deepStrictEqual(emittedSequences, []);
		});

		it("should reset incomplete UTF-8 bytes on destroy", () => {
			processInput(Buffer.from([0xe4, 0xb8]));
			buffer.destroy();
			processInput(Buffer.from([0xad]));

			assert.notStrictEqual(emittedSequences.join(""), "中");
		});
	});

	describe("UTF-8 Buffer Decoding", () => {
		it("should reassemble a 3-byte CJK code point split across two Buffer chunks", () => {
			processInput(Buffer.from([0xe4, 0xb8]));
			assert.deepStrictEqual(emittedSequences, []);

			processInput(Buffer.from([0xad]));

			assert.deepStrictEqual(emittedSequences, ["中"]);
			assert.ok(!emittedSequences.join("").includes("\uFFFD"));
		});

		it("should reassemble 4-byte emoji split 1+3 and 3+1", () => {
			const emoji = Buffer.from("🎉", "utf8");
			processInput(emoji.subarray(0, 1));
			processInput(emoji.subarray(1));
			assert.deepStrictEqual(emittedSequences, ["🎉"]);

			emittedSequences = [];
			processInput(emoji.subarray(0, 3));
			processInput(emoji.subarray(3));
			assert.deepStrictEqual(emittedSequences, ["🎉"]);
		});

		it("should hold trailing incomplete UTF-8 bytes across flush until completion", () => {
			processInput(Buffer.from([0xe4, 0xb8]));
			assert.deepStrictEqual(emittedSequences, []);
			assert.deepStrictEqual(buffer.flush(), []);

			processInput(Buffer.from([0xad]));

			assert.deepStrictEqual(emittedSequences, ["中"]);
			assert.ok(!emittedSequences.join("").includes("\uFFFD"));
		});

		it("should preserve legacy single-byte high-bit meta conversion", () => {
			processInput(Buffer.from([0x9b]));
			assert.deepStrictEqual(emittedSequences, ["\x1b\u001b"]);
		});
	});
});

describe("StdinBuffer unbracketed paste bursts", () => {
	let burst: StdinBuffer;
	let burstData: string[];
	let burstPastes: string[];
	let now: number;

	beforeEach(() => {
		now = 1000;
		burstData = [];
		burstPastes = [];
		burst = new StdinBuffer({ timeout: 10, burstWindowMs: 20, now: () => now });
		burst.on("data", (sequence) => {
			burstData.push(sequence);
		});
		burst.on("paste", (content) => {
			burstPastes.push(content);
		});
	});

	it("emits a one-chunk multiline burst as a single paste and submits nothing", () => {
		burst.process("line1\nline2\nline3");
		assert.deepStrictEqual(burstPastes, ["line1\nline2\nline3"]);
		assert.deepStrictEqual(burstData, []);
	});

	it("coalesces a burst split across chunks within the window into one block", () => {
		burst.process("line1\nline2\n");
		burst.process("line3\n");
		assert.deepStrictEqual(burstPastes, ["line1\nline2\n"]);
		assert.deepStrictEqual(burstData, ["l", "i", "n", "e", "3"]);
		burst.flush();
		assert.deepStrictEqual(burstPastes, ["line1\nline2\n", "\n"]);
		assert.deepStrictEqual(burstData, ["l", "i", "n", "e", "3"]);
	});

	it("submits a keystroke-paced Enter immediately without holding", () => {
		burst.process("a");
		now += 1000;
		burst.process("\n");
		assert.deepStrictEqual(burstData, ["a", "\n"]);
		assert.deepStrictEqual(burstPastes, []);
	});

	it("holds a burst-paced trailing newline until flush, then submits once", () => {
		burst.process("a");
		now += 5;
		burst.process("b\n");
		assert.deepStrictEqual(burstData, ["a", "b"]);
		burst.flush();
		assert.deepStrictEqual(burstData, ["a", "b", "\n"]);
		assert.deepStrictEqual(burstPastes, []);
	});

	it("forwards a bare Enter read at once even right after other input", () => {
		burst.process("\n");
		burst.process("\r");
		assert.deepStrictEqual(burstData, ["\n", "\r"]);
		assert.deepStrictEqual(burstPastes, []);
	});

	it("emits a first-ever single-line input immediately", () => {
		burst.process("solo\n");
		assert.deepStrictEqual(burstData, ["s", "o", "l", "o", "\n"]);
		assert.deepStrictEqual(burstPastes, []);
	});

	it("keeps a fast double Enter as two submits instead of a paste", () => {
		burst.process("a");
		burst.process("\n");
		burst.process("\n");
		assert.deepStrictEqual(burstPastes, []);
		burst.flush();
		assert.deepStrictEqual(burstData, ["a", "\n", "\n"]);
	});

	it("leaves bracketed pastes on the existing marker path", () => {
		burst.process("\x1b[200~a\nb\x1b[201~");
		assert.deepStrictEqual(burstPastes, ["a\nb"]);
		assert.deepStrictEqual(burstData, []);
	});

	it("treats a one-chunk two-line paste as a paste instead of submitting its first line", () => {
		burst.process("first\nsecond");
		assert.deepStrictEqual(burstPastes, ["first\nsecond"]);
		assert.deepStrictEqual(burstData, []);
	});

	it("keeps the newline that ends a paste split across reads inside the paste", () => {
		burst.process("line1\nline2\n");
		now += 5;
		burst.process("line3\n");
		burst.flush();
		assert.deepStrictEqual(burstData, ["l", "i", "n", "e", "3"]);
		assert.deepStrictEqual(burstPastes, ["line1\nline2\n", "\n"]);
	});

	it("submits exactly once when a lone Enter follows a paste after a pause", () => {
		burst.process("line1\nline2\nline3");
		now += 1000;
		burst.process("\r");
		assert.deepStrictEqual(burstPastes, ["line1\nline2\nline3"]);
		assert.deepStrictEqual(burstData, ["\r"]);
	});

	it("releases a held newline on time even when an empty read arrives while it is held", async () => {
		const timed = new StdinBuffer({ timeout: 10, burstWindowMs: 20 });
		const data: string[] = [];
		const pastes: string[] = [];
		timed.on("data", (sequence) => data.push(sequence));
		timed.on("paste", (content) => pastes.push(content));
		const released = new Promise<void>((resolve, reject) => {
			const bound = setTimeout(() => reject(new Error("held newline was never released")), 2000);
			timed.on("data", (sequence) => {
				if (sequence === "\n") {
					clearTimeout(bound);
					resolve();
				}
			});
		});
		timed.process("a");
		timed.process("b\n");
		timed.process(Buffer.from([0xf0, 0x9f]));
		await released;
		assert.deepStrictEqual(data, ["a", "b", "\n"]);
		assert.deepStrictEqual(pastes, []);
		timed.destroy();
	});

	it("does not glue a newline held before an empty read into a later read's paste", () => {
		burst.process("a");
		now += 5;
		burst.process("b\n");
		burst.process(Buffer.from([0xf0, 0x9f]));
		now += 1000;
		burst.process(Buffer.from([0x98, 0x80, 0x0a, 0x78]));
		assert.deepStrictEqual(burstData.slice(0, 3), ["a", "b", "\n"]);
		assert.ok(
			burstPastes.every((paste) => !paste.startsWith("\n")),
			JSON.stringify(burstPastes),
		);
	});

	it("keeps a CRLF burst wholly inside the paste", () => {
		burst.process("l1\r\nl2\r\n");
		assert.deepStrictEqual(burstPastes, ["l1\r\nl2\r\n"]);
		assert.deepStrictEqual(burstData, []);
	});

	it("keeps a CR-only burst that ends in CR inside the paste", () => {
		burst.process("m1\rm2\r");
		burst.flush();
		assert.deepStrictEqual(burstPastes, ["m1\rm2\r"]);
		assert.deepStrictEqual(burstData, []);
	});

	it("takes the CR ending an LF burst as the Enter that submits it (senpi#3076)", () => {
		burst.process("line1\nline2\r");
		assert.deepStrictEqual(burstPastes, ["line1\nline2"]);
		burst.flush();
		assert.deepStrictEqual(burstData, ["\r"]);
	});

	it("keeps a CR that follows a CR-only burst paste inside that paste", () => {
		burst.process("m1\rm2");
		burst.process("\r");
		burst.flush();
		assert.deepStrictEqual(burstPastes, ["m1\rm2", "\r"]);
		assert.deepStrictEqual(burstData, []);
	});

	it("submits a CR that follows a burst paste inside the window instead of pasting it (senpi#3076)", () => {
		burst.process("line1\nline2\nline3");
		burst.process("\r");
		assert.deepStrictEqual(burstPastes, ["line1\nline2\nline3"]);
		assert.deepStrictEqual(burstData, ["\r"]);
	});

	it("emits a CRLF pair split across reads as its own second paste event", () => {
		burst.process("line1\nline2\r");
		assert.deepStrictEqual(burstPastes, ["line1\nline2"]);
		burst.process("\n");
		burst.flush();
		assert.deepStrictEqual(burstPastes, ["line1\nline2", "\r\n"]);
		assert.deepStrictEqual(burstData, []);
	});

	it("releases a held submit before a read that is not a CRLF continuation", () => {
		burst.process("line1\nline2\r");
		burst.process("next");
		assert.deepStrictEqual(burstData, ["\r", "n", "e", "x", "t"]);
	});
});
