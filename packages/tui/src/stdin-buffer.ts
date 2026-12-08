/**
 * StdinBuffer buffers input and emits complete sequences.
 *
 * This is necessary because stdin data events can arrive in partial chunks,
 * especially for escape sequences like mouse events. Without buffering,
 * partial sequences can be misinterpreted as regular keypresses.
 *
 * For example, the mouse SGR sequence `\x1b[<35;20;5m` might arrive as:
 * - Event 1: `\x1b`
 * - Event 2: `[<35`
 * - Event 3: `;20;5m`
 *
 * The buffer accumulates these until a complete sequence is detected.
 * Call the `process()` method to feed input data.
 *
 * Based on code from OpenTUI (https://github.com/anomalyco/opentui)
 * MIT License - Copyright (c) 2025 opentui
 */

import { StringDecoder } from "node:string_decoder";
import { EventEmitter } from "events";
import { isStaleEscape } from "./escape-window.ts";
import {
	continuesStringSequence,
	introducerRemainderLength,
	normalizeC1StringControls,
	STRING_TAIL_WINDOW_MS,
	scanStringTail,
} from "./terminal-string-tail.ts";

const ESC = "\x1b";
const DEFAULT_SEQUENCE_TIMEOUT_MS = 50;
const DEFAULT_ESCAPE_TIMEOUT_MS = 50;
const DEFAULT_BURST_WINDOW_MS = 20;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const LINE_BREAK = /\r\n|\r|\n/g;

/** The end of `held` that the next read can still complete into a bracketed paste opener. */
function heldPasteOpenerPrefix(held: string): string {
	for (let length = Math.min(held.length, BRACKETED_PASTE_START.length - 1); length > 0; length--) {
		const prefix = BRACKETED_PASTE_START.slice(0, length);
		if (held.endsWith(prefix)) return prefix;
	}
	return "";
}

/**
 * 8-bit string controls become their 7-bit form only outside bracketed paste bodies, which stay verbatim.
 * `held` is input already buffered from earlier reads: an opener split across reads starts there, so the
 * scan runs over its partial opener joined to `text` and returns only the part that came from `text`.
 */
function normalizeOutsidePastes(text: string, inPaste: boolean, held: string): string {
	const context = inPaste ? "" : heldPasteOpenerPrefix(held);
	let normalized = "";
	let rest = context + text;
	let pasting = inPaste;
	for (;;) {
		const marker = pasting ? BRACKETED_PASTE_END : BRACKETED_PASTE_START;
		const index = rest.indexOf(marker);
		const segment = index === -1 ? rest : rest.slice(0, index + marker.length);
		normalized += pasting ? segment : normalizeC1StringControls(segment);
		if (index === -1) return normalized.slice(context.length);
		rest = rest.slice(index + marker.length);
		pasting = !pasting;
	}
}
const TRAILING_LINE_BREAK_RUN = /(\r\n|\r|\n)+$/;
const LINE_BREAK_BEFORE_TEXT = /[\r\n][^\r\n]/;

function countLineBreaks(text: string): number {
	const matches = text.match(LINE_BREAK);
	return matches === null ? 0 : matches.length;
}

/**
 * How a held trailing line break is released. `paste` closes the burst paste it landed in; `enter` is a
 * submit, so only the LF half of a split CRLF pair may still join it; `keystroke` is a plain line break.
 */
type HeldLineBreakKind = "keystroke" | "paste" | "enter";

type StatefulStringDecoder = StringDecoder & {
	readonly lastNeed?: number;
};

/**
 * Check if a string is a complete escape sequence or needs more data
 */
function isCompleteSequence(data: string): "complete" | "incomplete" | "not-escape" {
	if (!data.startsWith(ESC)) {
		return "not-escape";
	}

	if (data.length === 1) {
		return "incomplete";
	}

	const afterEsc = data.slice(1);

	// CSI sequences: ESC [
	if (afterEsc.startsWith("[")) {
		// Check for old-style mouse sequence: ESC[M + 3 bytes
		if (afterEsc.startsWith("[M")) {
			// Old-style mouse needs ESC[M + 3 bytes = 6 total
			return data.length >= 6 ? "complete" : "incomplete";
		}
		return isCompleteCsiSequence(data);
	}

	// OSC sequences: ESC ]
	if (afterEsc.startsWith("]")) {
		return isCompleteOscSequence(data);
	}

	// DCS sequences: ESC P ... ESC \ (includes XTVersion responses)
	if (afterEsc.startsWith("P")) {
		return isCompleteDcsSequence(data);
	}

	// APC sequences: ESC _ ... ESC \ (includes Kitty graphics responses)
	if (afterEsc.startsWith("_")) {
		return isCompleteApcSequence(data);
	}

	// SS3 sequences: ESC O
	if (afterEsc.startsWith("O")) {
		// ESC O followed by a single character
		return afterEsc.length >= 2 ? "complete" : "incomplete";
	}

	// Meta key sequences: ESC followed by a single character
	if (afterEsc.length === 1) {
		return "complete";
	}

	// Unknown escape sequence - treat as complete
	return "complete";
}

/**
 * Check if CSI sequence is complete
 * CSI sequences: ESC [ ... followed by a final byte (0x40-0x7E)
 */
function isCompleteCsiSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}[`)) {
		return "complete";
	}

	// Need at least ESC [ and one more character
	if (data.length < 3) {
		return "incomplete";
	}

	const payload = data.slice(2);

	// CSI sequences end with a byte in the range 0x40-0x7E (@-~)
	// This includes all letters and several special characters
	const lastChar = payload[payload.length - 1];
	const lastCharCode = lastChar.charCodeAt(0);

	if (lastCharCode >= 0x40 && lastCharCode <= 0x7e) {
		// Special handling for SGR mouse sequences
		// Format: ESC[<B;X;Ym or ESC[<B;X;YM
		if (payload.startsWith("<")) {
			// Must have format: <digits;digits;digits[Mm]
			const mouseMatch = /^<\d+;\d+;\d+[Mm]$/.test(payload);
			if (mouseMatch) {
				return "complete";
			}
			// If it ends with M or m but doesn't match the pattern, still incomplete
			if (lastChar === "M" || lastChar === "m") {
				// Check if we have the right structure
				const parts = payload.slice(1, -1).split(";");
				if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p))) {
					return "complete";
				}
			}

			return "incomplete";
		}

		return "complete";
	}

	return "incomplete";
}

/**
 * Check if OSC sequence is complete
 * OSC sequences: ESC ] ... ST (where ST is ESC \ or BEL)
 */
function isCompleteOscSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}]`)) {
		return "complete";
	}

	// OSC sequences end with ST (ESC \) or BEL (\x07)
	if (data.endsWith(`${ESC}\\`) || data.endsWith("\x07")) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if DCS (Device Control String) sequence is complete
 * DCS sequences: ESC P ... ST (where ST is ESC \)
 * Used for XTVersion responses like ESC P >| ... ESC \
 */
function isCompleteDcsSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}P`)) {
		return "complete";
	}

	// DCS sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if APC (Application Program Command) sequence is complete
 * APC sequences: ESC _ ... ST (where ST is ESC \)
 * Used for Kitty graphics responses like ESC _ G ... ESC \
 */
function isCompleteApcSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}_`)) {
		return "complete";
	}

	// APC sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Split accumulated buffer into complete sequences
 */
function parseUnmodifiedKittyPrintableCodepoint(sequence: string): number | undefined {
	const match = sequence.match(/^\x1b\[(\d+)(?::\d*)?(?::\d+)?u$/);
	if (!match) return undefined;

	const codepoint = parseInt(match[1]!, 10);
	return codepoint >= 32 ? codepoint : undefined;
}

function extractCompleteSequences(buffer: string): { sequences: string[]; remainder: string } {
	const sequences: string[] = [];
	let pos = 0;

	while (pos < buffer.length) {
		const remaining = buffer.slice(pos);

		// Try to extract a sequence starting at this position
		if (remaining.startsWith(ESC)) {
			// Find the end of this escape sequence
			let seqEnd = 1;
			while (seqEnd <= remaining.length) {
				const candidate = remaining.slice(0, seqEnd);
				const status = isCompleteSequence(candidate);

				if (status === "complete") {
					// WezTerm with enable_kitty_keyboard sends the Escape key press as a
					// raw '\x1b' byte (simple text path in encode_kitty, ignoring
					// DISAMBIGUATE_ESCAPE_CODES) and the release as a full Kitty CSI-u
					// sequence. These arrive concatenated as '\x1b\x1b[27;...u'.
					// The buffer would normally treat '\x1b\x1b' as a complete meta-key
					// sequence (ESC + single char), leaving '[27;...u' to be typed as
					// plain text. If the character immediately following '\x1b\x1b'
					// would begin a new escape sequence, emit only the first ESC and
					// restart from the second.
					if (candidate === "\x1b\x1b") {
						const nextChar = remaining[seqEnd];
						if (
							nextChar === "[" || // CSI
							nextChar === "]" || // OSC
							nextChar === "O" || // SS3
							nextChar === "P" || // DCS
							nextChar === "_" // APC
						) {
							sequences.push(ESC);
							pos += 1;
							break;
						}
					}
					sequences.push(candidate);
					pos += seqEnd;
					break;
				} else if (status === "incomplete") {
					seqEnd++;
				} else {
					// Should not happen when starting with ESC
					sequences.push(candidate);
					pos += seqEnd;
					break;
				}
			}

			if (seqEnd > remaining.length) {
				return { sequences, remainder: remaining };
			}
		} else {
			const codepoint = remaining.codePointAt(0)!;
			const character = String.fromCodePoint(codepoint);
			sequences.push(character);
			pos += character.length;
		}
	}

	return { sequences, remainder: "" };
}

export type StdinBufferOptions = {
	/**
	 * Maximum time to wait for an incomplete sequence such as CSI or mouse
	 * (default: 50ms).
	 */
	timeout?: number;
	/**
	 * Maximum time to wait after a lone ESC before treating it as Escape
	 * (default: 10ms). Increase for high-latency Alt+key input (SSH).
	 */
	escapeTimeout?: number;
	/**
	 * Window after the previous input inside which a trailing newline is held
	 * as a possible paste fragment instead of being emitted at once
	 * (default: 20ms). Keystroke-paced input is unaffected.
	 */
	burstWindowMs?: number;
	/**
	 * Clock used for burst pacing (default: Date.now). Tests inject a manual clock.
	 */
	now?: () => number;
};

export type StdinBufferEventMap = {
	data: [string];
	paste: [string];
};

/**
 * Buffers stdin input and emits complete sequences via the 'data' event.
 * Handles partial escape sequences that arrive across multiple chunks.
 */
export class StdinBuffer extends EventEmitter<StdinBufferEventMap> {
	private buffer: string = "";
	private timeout: ReturnType<typeof setTimeout> | null = null;
	private readonly timeoutMs: number;
	private readonly escapeTimeoutMs: number;
	private mouseFragmentStartedAt?: number;
	private discardingMouseFragment = false;
	/** What the flush timer last released, until the next read decides whether it continues it. */
	private timerReleased: { sequence: string; at: number } | undefined;
	/** Set while dropping the tail of a string sequence whose head the flush timer released. */
	private stringTail: { afterEsc: boolean; at: number } | undefined;
	private pasteMode: boolean = false;
	private pasteBuffer: string = "";
	private pendingKittyPrintableCodepoint: number | undefined;
	private decoder: StatefulStringDecoder = new StringDecoder("utf8");
	private readonly burstWindowMs: number;
	private readonly clock: () => number;
	private lastInputAt: number | undefined;
	private heldNewline: string = "";
	private heldNewlineKind: HeldLineBreakKind = "keystroke";
	private lastBurstPasteAt: number | undefined;
	/** True when the last burst paste's own line breaks were bare CR (an unbracketed paste from xterm/VTE/iTerm2). */
	private lastBurstPasteUsesCrLineBreaks = false;
	private burstTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(options: StdinBufferOptions = {}) {
		super();
		this.timeoutMs = options.timeout ?? DEFAULT_SEQUENCE_TIMEOUT_MS;
		this.escapeTimeoutMs = options.escapeTimeout ?? DEFAULT_ESCAPE_TIMEOUT_MS;
		this.burstWindowMs = options.burstWindowMs ?? DEFAULT_BURST_WINDOW_MS;
		this.clock = options.now ?? Date.now;
	}

	public process(data: string | Buffer): void {
		// Clear any pending timeout
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		let str: string;
		let decodedFromBuffer = false;
		if (Buffer.isBuffer(data)) {
			const hasPendingUtf8Bytes = (this.decoder.lastNeed ?? 0) > 0;
			if (!hasPendingUtf8Bytes && data.length === 1 && data[0]! >= 0x80 && data[0]! < 0xc2) {
				const byte = data[0]! - 128;
				str = `\x1b${String.fromCharCode(byte)}`;
			} else {
				str = this.decoder.write(data);
				decodedFromBuffer = true;
			}
		} else {
			str = data;
		}
		str = normalizeOutsidePastes(str, this.pasteMode, this.buffer);

		if (str.length === 0 && this.buffer.length === 0) {
			if (!decodedFromBuffer) {
				this.emitDataSequence("");
			}
			return;
		}

		if (this.discardingMouseFragment) {
			const terminator = str.search(/[\x40-\x7e]/);
			const escapeIndex = str.indexOf(ESC);
			if (escapeIndex !== -1 && (terminator === -1 || escapeIndex < terminator)) {
				str = str.slice(escapeIndex);
			} else {
				if (terminator === -1) return;
				str = str.slice(terminator + 1);
			}
			this.discardingMouseFragment = false;
		}
		if (str.length > 0) {
			const released = this.timerReleased;
			this.timerReleased = undefined;
			// A report's pieces arrive within read latency; a later read is typing, never the released head's tail.
			if (
				released !== undefined &&
				this.clock() - released.at < STRING_TAIL_WINDOW_MS &&
				continuesStringSequence(released.sequence, str)
			) {
				const head = released.sequence;
				this.stringTail = { afterEsc: head.length > 2 && head.endsWith(ESC), at: this.clock() };
				str = str.slice(introducerRemainderLength(head));
			}
		}
		// A tail whose terminator never came (a truncated report) expires instead of swallowing later typing.
		if (this.stringTail && str.length > 0 && this.clock() - this.stringTail.at >= STRING_TAIL_WINDOW_MS) {
			this.stringTail = undefined;
		}
		if (this.stringTail) {
			const scan = scanStringTail(str, this.stringTail.afterEsc);
			if (scan.kind === "pending") {
				this.stringTail = { afterEsc: scan.afterEsc, at: str.length > 0 ? this.clock() : this.stringTail.at };
				return;
			}
			this.stringTail = undefined;
			str = str.slice(scan.index);
			if (str.length === 0) return;
		}
		// Only a read that adds input takes over a held line break. A read that leaves above (an empty
		// decode of half a multibyte character, a dropped mouse fragment) must keep its release timer running.
		if (this.burstTimer) {
			clearTimeout(this.burstTimer);
			this.burstTimer = null;
		}
		const chunkAt = str.length > 0 ? this.clock() : undefined;
		const burstGap = chunkAt !== undefined && this.lastInputAt !== undefined ? chunkAt - this.lastInputAt : undefined;
		if (chunkAt !== undefined) {
			this.lastInputAt = chunkAt;
		}
		if (
			isStaleEscape(this.buffer, burstGap, this.escapeTimeoutMs) &&
			!((burstGap ?? 0) < STRING_TAIL_WINDOW_MS && continuesStringSequence(ESC, str))
		) {
			this.buffer = "";
			this.emitDataSequence(ESC);
		}
		this.buffer += str;
		if (this.heldNewline.length > 0) {
			// The clock decides, not timer delivery: a read outside the window means the held line
			// break was an Enter, even when its release timer has not fired yet (a stalled loop).
			if (burstGap !== undefined && burstGap >= this.burstWindowMs) {
				this.releaseHeldNewline();
			} else if (this.heldNewlineKind === "enter" && !this.buffer.startsWith("\n")) {
				// A held Enter only continues into the LF half of a CRLF pair; any other read means the submit
				// stands, so the Enter lands before that read is framed.
				this.releaseHeldNewline();
			} else {
				this.buffer = this.heldNewline + this.buffer;
				this.heldNewline = "";
				this.heldNewlineKind = "keystroke";
			}
		}

		if (this.pasteMode) {
			this.pasteBuffer += this.buffer;
			this.buffer = "";

			const endIndex = this.pasteBuffer.indexOf(BRACKETED_PASTE_END);
			if (endIndex !== -1) {
				const pastedContent = this.pasteBuffer.slice(0, endIndex);
				const remaining = this.pasteBuffer.slice(endIndex + BRACKETED_PASTE_END.length);

				this.pasteMode = false;
				this.pasteBuffer = "";
				this.pendingKittyPrintableCodepoint = undefined;

				this.emit("paste", pastedContent);

				if (remaining.length > 0) {
					this.process(remaining);
				}
			}
			return;
		}

		const startIndex = this.buffer.indexOf(BRACKETED_PASTE_START);
		if (startIndex !== -1) {
			if (startIndex > 0) {
				const beforePaste = this.buffer.slice(0, startIndex);
				const result = extractCompleteSequences(beforePaste);
				for (const sequence of result.sequences) {
					this.emitDataSequence(sequence);
				}
			}

			this.pendingKittyPrintableCodepoint = undefined;
			this.buffer = this.buffer.slice(startIndex + BRACKETED_PASTE_START.length);
			this.pasteMode = true;
			this.pasteBuffer = this.buffer;
			this.buffer = "";

			const endIndex = this.pasteBuffer.indexOf(BRACKETED_PASTE_END);
			if (endIndex !== -1) {
				const pastedContent = this.pasteBuffer.slice(0, endIndex);
				const remaining = this.pasteBuffer.slice(endIndex + BRACKETED_PASTE_END.length);

				this.pasteMode = false;
				this.pasteBuffer = "";
				this.pendingKittyPrintableCodepoint = undefined;

				this.emit("paste", pastedContent);

				if (remaining.length > 0) {
					this.process(remaining);
				}
			}
			return;
		}

		if (this.consumeUnbracketedBurst(burstGap)) {
			return;
		}

		const result = extractCompleteSequences(this.buffer);
		this.buffer = result.remainder;
		if (this.buffer.startsWith("\x1b[<")) {
			this.mouseFragmentStartedAt ??= Date.now();
			if (this.buffer.length > 64) {
				this.buffer = "";
				this.discardingMouseFragment = true;
			}
		} else {
			this.mouseFragmentStartedAt = undefined;
		}

		for (const sequence of result.sequences) {
			this.emitDataSequence(sequence);
		}

		if (this.buffer.length > 0) {
			const timeoutMs = this.buffer === ESC ? this.escapeTimeoutMs : this.timeoutMs;
			this.timeout = setTimeout(() => {
				const flushed = this.flush();

				for (const sequence of flushed) {
					this.emitDataSequence(sequence);
				}
				const sequence = flushed.at(-1);
				this.timerReleased = sequence === undefined ? undefined : { sequence, at: this.clock() };
			}, timeoutMs);
		}
	}

	private consumeUnbracketedBurst(burstGap: number | undefined): boolean {
		const text = this.buffer;
		if (text.length === 0 || text.includes(ESC) || text.includes(BRACKETED_PASTE_START)) {
			return false;
		}
		const breaks = countLineBreaks(text);
		if (breaks === 0) {
			return false;
		}
		const trailing = text.match(TRAILING_LINE_BREAK_RUN)?.[0];
		const trailingEndsWithCr = trailing !== undefined && trailing.endsWith("\r");
		// An unbracketed paste from a terminal that turns pasted newlines into bare CR (xterm, VTE, iTerm2) carries
		// no LF at all, so its own trailing CR closes that paste. Only a burst whose breaks include LF or CRLF can
		// end in the Enter key that submits it; anything else would submit a human's CR-only paste.
		const crOnlyPasteBurst = trailingEndsWithCr && !text.includes("\n") && /[^\r\n]/.test(text);
		// Typing delivers one key per read, so a single read that holds two line breaks, or text after a
		// line break, is pasted. Both carry text: a run of bare Enters stays keystrokes.
		if ((breaks >= 2 || LINE_BREAK_BEFORE_TEXT.test(text)) && /[^\r\n]/.test(text)) {
			const endsWithEnter = trailingEndsWithCr && !crOnlyPasteBurst;
			const body = endsWithEnter ? text.slice(0, -1) : text;
			this.buffer = "";
			this.lastBurstPasteAt = this.lastInputAt;
			this.lastBurstPasteUsesCrLineBreaks = !body.includes("\n");
			this.emit("paste", body);
			if (endsWithEnter) {
				// The paste is committed first, so the Enter that trails it submits the block after it. It waits out
				// the window only because a CRLF split across reads still belongs to its paste.
				this.holdTrailingNewline("\r", "enter");
			}
			return true;
		}
		if (trailing === undefined || burstGap === undefined || burstGap >= this.burstWindowMs) {
			return false;
		}
		const head = text.slice(0, text.length - trailing.length);
		// A newline that lands inside the window right after a burst paste ends that paste: releasing it
		// as Enter would submit the block, which the same text in one read never does.
		const endsPaste =
			this.lastBurstPasteAt !== undefined &&
			this.lastInputAt !== undefined &&
			this.lastInputAt - this.lastBurstPasteAt < this.burstWindowMs;
		// A CR closing a burst whose own breaks were bare CR continues that paste, exactly as the same text in one
		// read keeps it; after an LF/CRLF paste it is the Enter key the sender pressed.
		const crContinuesPaste = endsPaste && this.lastBurstPasteUsesCrLineBreaks;
		// A read of bare line breaks is a keystroke unless it closes a paste, and a submit is never held back.
		if ((trailingEndsWithCr && !crContinuesPaste) || (head.length === 0 && !endsPaste)) {
			return false;
		}
		for (const chunk of head) {
			this.emitDataSequence(chunk);
		}
		this.buffer = "";
		this.holdTrailingNewline(trailing, endsPaste ? "paste" : "keystroke");
		return true;
	}

	private holdTrailingNewline(run: string, kind: HeldLineBreakKind): void {
		this.heldNewline = run;
		this.heldNewlineKind = kind;
		if (this.burstTimer) {
			clearTimeout(this.burstTimer);
		}
		this.burstTimer = setTimeout(() => {
			this.burstTimer = null;
			this.releaseHeldNewline();
		}, this.burstWindowMs);
	}

	private releaseHeldNewline(): void {
		if (this.heldNewline.length === 0) {
			return;
		}
		const held = this.heldNewline;
		const kind = this.heldNewlineKind;
		this.heldNewline = "";
		this.heldNewlineKind = "keystroke";
		if (kind === "paste") {
			this.emit("paste", held);
			return;
		}
		for (const chunk of held) {
			this.emitDataSequence(chunk);
		}
	}

	private emitDataSequence(sequence: string): void {
		const rawCodepoint = sequence.length === 1 ? sequence.codePointAt(0) : undefined;
		if (rawCodepoint !== undefined && rawCodepoint === this.pendingKittyPrintableCodepoint) {
			this.pendingKittyPrintableCodepoint = undefined;
			return;
		}

		this.pendingKittyPrintableCodepoint = parseUnmodifiedKittyPrintableCodepoint(sequence);
		this.emit("data", sequence);
	}

	flush(): string[] {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		if (this.burstTimer) {
			clearTimeout(this.burstTimer);
			this.burstTimer = null;
		}
		this.releaseHeldNewline();

		if (this.buffer.length === 0) {
			return [];
		}

		if (this.buffer.startsWith("\x1b[<")) {
			const remaining = 750 - (Date.now() - (this.mouseFragmentStartedAt ?? Date.now()));
			if (remaining > 0 && this.buffer.length <= 64) {
				this.timeout = setTimeout(() => this.flush(), remaining);
			} else {
				this.buffer = "";
				this.mouseFragmentStartedAt = undefined;
				this.discardingMouseFragment = true;
			}
			return [];
		}

		const sequences = [this.buffer];
		this.buffer = "";
		this.pendingKittyPrintableCodepoint = undefined;
		return sequences;
	}

	clear(): void {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		if (this.burstTimer) {
			clearTimeout(this.burstTimer);
			this.burstTimer = null;
		}
		this.heldNewline = "";
		this.heldNewlineKind = "keystroke";
		this.lastBurstPasteAt = undefined;
		this.lastBurstPasteUsesCrLineBreaks = false;
		this.buffer = "";
		this.pasteMode = false;
		this.pasteBuffer = "";
		this.mouseFragmentStartedAt = undefined;
		this.discardingMouseFragment = false;
		this.timerReleased = undefined;
		this.stringTail = undefined;
		this.pendingKittyPrintableCodepoint = undefined;
		this.decoder = new StringDecoder("utf8");
	}

	getBuffer(): string {
		return this.buffer;
	}

	destroy(): void {
		this.clear();
	}
}
