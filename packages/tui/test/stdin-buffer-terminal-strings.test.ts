import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { StdinBuffer } from "../src/stdin-buffer.ts";

// senpi#4352: a Kitty graphics delete APC echoed back by the terminal reached the prompt as
// `Ga=d,d=I,i=1578415760,q=2`. The flush timer released the head of the string sequence before its
// tail was read, and the tail was framed as typed characters.
const APC = "\x1b_Ga=d,d=I,i=1578415760,q=2\x1b\\";
const APC_8BIT = "\u009fGa=d,d=I,i=1578415760,q=2\u009c";
const FLUSH_TICK_MS = 100;

type Capture = { buffer: StdinBuffer; data: string[]; pastes: string[] };

function capture(): Capture {
	const buffer = new StdinBuffer();
	const data: string[] = [];
	const pastes: string[] = [];
	buffer.on("data", (sequence) => data.push(sequence));
	buffer.on("paste", (content) => pastes.push(content));
	return { buffer, data, pastes };
}

function typed(sequences: readonly string[]): string {
	return sequences.filter((sequence) => !sequence.startsWith("\x1b")).join("");
}

function feed({ buffer }: Capture, parts: readonly string[], flushBetween: boolean): void {
	for (const part of parts) {
		buffer.process(part);
		if (flushBetween) mock.timers.tick(FLUSH_TICK_MS);
	}
}

function assertOnlyKeyAfter(input: Capture, parts: readonly string[], flushBetween: boolean): void {
	feed(input, parts, flushBetween);
	feed(input, ["x"], true);
	assert.equal(typed(input.data), "x", `split ${JSON.stringify(parts)} flush=${flushBetween}`);
	assert.deepEqual(input.pastes, []);
}

describe("StdinBuffer terminal string sequences (#4352)", () => {
	beforeEach(() => {
		mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
	});

	afterEach(() => {
		mock.timers.reset();
	});

	for (const [label, sequence] of [
		["7-bit APC", APC],
		["8-bit APC", APC_8BIT],
	] as const) {
		it(`${label} in one read reaches no prompt text`, () => {
			assertOnlyKeyAfter(capture(), [sequence], true);
		});

		it(`${label} split at every boundary reaches no prompt text, even when the flush timer fires mid-sequence`, () => {
			for (const flushBetween of [false, true]) {
				for (let cut = 1; cut < sequence.length; cut++) {
					assertOnlyKeyAfter(capture(), [sequence.slice(0, cut), sequence.slice(cut)], flushBetween);
				}
			}
		});
	}

	it("APC whose introducer, body pieces and terminator arrive in separate late reads reaches no prompt text", () => {
		assertOnlyKeyAfter(capture(), ["\x1b_", "Ga=d,d=I", ",i=1578415760,q=2", "\x1b", "\\"], true);
	});

	it("APC whose ESC was held past the escape window before its timer ran reaches no prompt text", () => {
		let clock = 0;
		const buffer = new StdinBuffer({ now: () => clock });
		const data: string[] = [];
		buffer.on("data", (sequence) => data.push(sequence));
		buffer.process("\x1b");
		clock += FLUSH_TICK_MS;
		buffer.process(APC.slice(1));
		assert.equal(typed(data), "");
	});

	for (const { label, head, later } of [
		{ label: "Escape then a typed word starting with P", head: "\x1b", later: ["Please", " ", "h", "e", "l", "p"] },
		{ label: "Alt+_ then a multi-character IME commit", head: "\x1b_", later: ["안녕", "하", "세", "요"] },
		{ label: "an APC whose terminator never came", head: "\x1b_Ga=d", later: [..."hello world"] },
	]) {
		it(`keeps typing that arrives long after ${label}`, () => {
			const input = capture();
			feed(input, [head], true);
			mock.timers.tick(5_000);
			feed(input, later, true);
			assert.equal(typed(input.data), later.join(""));
		});
	}

	it("keeps typing that arrives long after a string tail stopped without its terminator", () => {
		const input = capture();
		feed(input, ["\x1b_Ga=d", ",i=1"], true);
		mock.timers.tick(5_000);
		feed(input, [..."hello"], true);
		assert.equal(typed(input.data), "hello");
	});

	it("releases an Escape held long before a read shaped like a report body", () => {
		let clock = 0;
		const buffer = new StdinBuffer({ now: () => clock });
		const data: string[] = [];
		buffer.on("data", (sequence) => data.push(sequence));
		buffer.process("\x1b");
		clock += 5_000;
		buffer.process("]10;x");
		buffer.process("y");
		mock.timers.tick(FLUSH_TICK_MS);
		assert.equal(data[0], "\x1b");
		assert.equal(typed(data), "]10;xy");
	});

	it("keeps a word starting with P that arrives in one read right after Escape", () => {
		const input = capture();
		feed(input, ["\x1b", "Please", "!"], true);
		assert.equal(typed(input.data), "Please!");
	});

	it("releases an Escape held past the escape window before a word starting with P", () => {
		let clock = 0;
		const buffer = new StdinBuffer({ now: () => clock });
		const data: string[] = [];
		buffer.on("data", (sequence) => data.push(sequence));
		buffer.process("\x1b");
		clock += 5_000;
		buffer.process("Please");
		buffer.process("h");
		buffer.process("i");
		mock.timers.tick(FLUSH_TICK_MS);
		assert.equal(data[0], "\x1b");
		assert.equal(typed(data), "Pleasehi");
	});

	it("keeps an 8-bit string control inside a bracketed paste whether or not the paste is split", () => {
		const whole = capture();
		feed(whole, ["\x1b[200~a\u009fb\x1b[201~"], true);
		const split = capture();
		feed(split, ["\x1b[200~a", "\u009fb\x1b[201~"], true);
		assert.deepEqual(whole.pastes, ["a\u009fb"]);
		assert.deepEqual(split.pastes, ["a\u009fb"]);
	});

	it("keeps an 8-bit string control inside a bracketed paste whose opener or closer spans reads", () => {
		const paste = "\x1b[200~a\u009fb\x1b[201~";
		const closerAt = paste.indexOf("\x1b[201~");
		const cuts = [1, 2, 3, 4, 5, closerAt + 1, closerAt + 2, closerAt + 3, closerAt + 4, closerAt + 5];
		for (const cut of cuts) {
			const input = capture();
			feed(input, [paste.slice(0, cut), paste.slice(cut)], false);
			assert.deepEqual(input.pastes, ["a\u009fb"], `split at ${cut}`);
		}
	});

	it("keeps single keystrokes after a legacy Alt+_ or Escape press", () => {
		const altUnderscore = capture();
		feed(altUnderscore, ["\x1b_", "x"], true);
		assert.deepEqual(altUnderscore.data, ["\x1b_", "x"]);

		const escape = capture();
		feed(escape, ["\x1b", "_"], true);
		assert.deepEqual(escape.data, ["\x1b", "_"]);
	});
});
