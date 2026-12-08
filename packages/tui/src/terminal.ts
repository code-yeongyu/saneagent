import * as fs from "node:fs";
import * as path from "node:path";
import { setKittyProtocolActive } from "./keys.ts";
import { isMultiplexerSession } from "./mux.ts";
import { isNativeModifierPressed } from "./native-modifiers.ts";
import { getNativePlatformHelper } from "./native-platform.ts";
import { observeProcessStderrWrites } from "./stderr-observer.ts";
import { StdinBuffer } from "./stdin-buffer.ts";
import { queryTmuxCursorPosition } from "./tmux-cursor-query.ts";
import type { TmuxExecFile } from "./tmux-image-probe.ts";
import { isWslSession } from "./wsl-session.ts";

const TERMINAL_PROGRESS_KEEPALIVE_MS = 1000;
const TERMINAL_PROGRESS_ACTIVE_SEQUENCE = "\x1b]9;4;3\x07";
const TERMINAL_PROGRESS_CLEAR_SEQUENCE = "\x1b]9;4;0\x07";
const NATIVE_SHIFT_ENTER_SEQUENCE = "\x1b[13;2u";
const APPLE_TERMINAL_ESCAPED_RETURN_SEQUENCE = "\x1b\r";
const DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS = 7;
const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN"]);
// Bun's macOS tty shim can report synchronous ioctl EIO as raw positive errno 5 without a string code.
const EIO_ERRNO = 5;
// Bun's tty shim can also drop both properties and leave the errno only in the message text
// (`new Error("setRawMode failed with errno: 5")` - no `code`, no `errno`), so the numeric
// fallback has to read the message. Restricted to errno values that are stable across darwin
// and linux: EIO (5) and EPIPE (32). ENOTCONN is deliberately excluded because its number
// differs per platform (57 on darwin, 107 on linux) and a wrong guess would swallow a live error.
const EPIPE_ERRNO = 32;
const DEAD_TERMINAL_ERRNOS = new Set([EIO_ERRNO, EPIPE_ERRNO]);
const ERRNO_IN_MESSAGE_PATTERN = /errno:\s*(\d+)/;
const KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS = 150;
const KITTY_KEYBOARD_PROTOCOL_QUERY = `\x1b[>${DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS}u\x1b[?u\x1b[c`;

export interface CursorPosition {
	row: number;
	column: number;
	page?: number;
}
export function parseCursorPositionResponse(sequence: string): CursorPosition | undefined {
	const match = /^\x1b\[\?(\d+);(\d+)(?:;(\d+))?R$/.exec(sequence);
	return match
		? {
				row: Number(match[1]),
				column: Number(match[2]),
				...(match[3] === undefined ? {} : { page: Number(match[3]) }),
			}
		: undefined;
}

export type KeyboardProtocolNegotiationSequence =
	| { type: "kitty-flags"; flags: number }
	| { type: "device-attributes" }
	| ({ type: "cursor-position" } & CursorPosition);

export function parseKeyboardProtocolNegotiationSequence(
	sequence: string,
): KeyboardProtocolNegotiationSequence | undefined {
	const cursorPosition = parseCursorPositionResponse(sequence);
	if (cursorPosition) return { type: "cursor-position", ...cursorPosition };
	const kittyFlags = sequence.match(/^\x1b\[\?(\d+)u$/);
	if (kittyFlags) {
		return { type: "kitty-flags", flags: Number.parseInt(kittyFlags[1]!, 10) };
	}
	if (/^\x1b\[\?[\d;]*c$/.test(sequence)) {
		return { type: "device-attributes" };
	}
	return undefined;
}

function isKeyboardProtocolNegotiationSequencePrefix(sequence: string): boolean {
	return sequence === "\x1b[" || /^\x1b\[\?[\d;]*$/.test(sequence);
}

export function isAppleTerminalSession(): boolean {
	return process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal";
}

/**
 * Refresh terminal dimensions on POSIX platforms by sending SIGWINCH to this process.
 * Best-effort: some environments (restricted seccomp or LSM policies) return EACCES
 * for `kill(2)`; in that case the dimensions refresh is skipped rather than crashing.
 */
export function refreshTerminalDimensions(): void {
	if (process.platform === "win32" || process.pid <= 0) return;
	try {
		process.kill(process.pid, "SIGWINCH");
	} catch {
		// Signal delivery not permitted in this environment; ignore.
	}
}

export function normalizeNativeShiftEnterInput(
	data: string,
	shouldDetectNativeShiftEnter: boolean,
	isShiftPressed: boolean,
): string {
	if (shouldDetectNativeShiftEnter && data === "\r" && isShiftPressed) return NATIVE_SHIFT_ENTER_SEQUENCE;
	return data;
}

/**
 * Terminal.app can deliver Shift+Return as ESC CR, which legacy key parsing reads as Alt+Enter.
 * The pressed native Shift keeps it apart from an Option-as-Meta Return, which stays Alt+Enter.
 */
export function normalizeAppleTerminalInput(data: string, isAppleTerminal: boolean, isShiftPressed: boolean): string {
	if (isAppleTerminal && data === APPLE_TERMINAL_ESCAPED_RETURN_SEQUENCE && isShiftPressed) {
		return NATIVE_SHIFT_ENTER_SEQUENCE;
	}
	return normalizeNativeShiftEnterInput(data, isAppleTerminal, isShiftPressed);
}

function interopSocketExists(socketPath: string): boolean {
	try {
		return fs.statSync(socketPath).isSocket();
	} catch {
		return false;
	}
}

/**
 * A terminal running directly on this WSL instance: Linux, no SSH or multiplexer between the terminal and
 * senpi, and a validated WSL interop socket. Callers check their terminal marker first, so ordinary
 * sessions never stat the socket.
 */
function isDirectWslInteropSession(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	socketExists: (socketPath: string) => boolean,
): boolean {
	if (platform !== "linux") return false;
	if (isMultiplexerSession(env) || env.SSH_CONNECTION?.trim() || env.SSH_CLIENT?.trim() || env.SSH_TTY?.trim()) {
		return false;
	}
	const interopPath = env.WSL_INTEROP?.trim();
	return interopPath !== undefined && /^\/run\/WSL\/\d+_interop$/.test(interopPath) && socketExists(interopPath);
}

export function isWarpWslSession(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	socketExists: (socketPath: string) => boolean = interopSocketExists,
): boolean {
	const isWarp = Boolean(env.WARP_SESSION_ID?.trim() || env.WARP_TERMINAL_SESSION_UUID?.trim());
	return isWarp && isDirectWslInteropSession(env, platform, socketExists);
}

/** Windows Terminal (`WT_SESSION`) hosting this WSL instance directly, with the same boundaries as Warp. */
export function isWindowsTerminalWslSession(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	socketExists: (socketPath: string) => boolean = interopSocketExists,
): boolean {
	return Boolean(env.WT_SESSION?.trim()) && isDirectWslInteropSession(env, platform, socketExists);
}

export function normalizeWarpWslShiftEnterInput(
	data: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	socketExists?: (socketPath: string) => boolean,
): string {
	return data === "\n" && isWarpWslSession(env, platform, socketExists) ? NATIVE_SHIFT_ENTER_SEQUENCE : data;
}

export function keyboardEnhancementEnabled(): boolean {
	const value = process.env.PI_TUI_KEYBOARD_PROTOCOL;
	if (value === undefined) return true;
	return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function isDeadTerminalError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if ("code" in error && typeof error.code === "string") return DEAD_TERMINAL_ERROR_CODES.has(error.code);
	if ("errno" in error && error.errno === EIO_ERRNO) return true;
	const messageErrno = ERRNO_IN_MESSAGE_PATTERN.exec(error.message);
	if (!messageErrno) return false;
	return DEAD_TERMINAL_ERRNOS.has(Number.parseInt(messageErrno[1]!, 10));
}

const STDIN_ERROR_HANDLER_GRACE_MS = 250;
const stdinErrorSubscribers = new Set<(err: Error) => void>();

export function __stdinErrorSubscriberCountForTests(): number {
	return stdinErrorSubscribers.size;
}
export function __stdinErrorDispatcherInstalledForTests(): boolean {
	return process.stdin.listeners("error").includes(dispatchStdinError);
}

/**
 * A vanished or re-backgrounded controlling terminal fails the next stdin
 * read with EIO; that is the only stdin error this module owns. Node reports
 * it as code "EIO" (errno -5), Bun's macOS tty shim as a bare positive
 * errno 5 — both shapes classify. Any other stdin failure (EBADF, EPIPE, an
 * unexpected platform error) keeps its default EventEmitter propagation so it
 * stays observable instead of being downgraded to a silently ignored error.
 */
function isTerminalDetachStdinError(err: Error): boolean {
	if ((err as NodeJS.ErrnoException).code === "EIO") return true;
	const errno = (err as NodeJS.ErrnoException).errno;
	return errno === EIO_ERRNO || errno === -EIO_ERRNO;
}

const dispatchStdinError = (err: Error): void => {
	if (!isTerminalDetachStdinError(err)) {
		// Our listener must not be the reason a non-EIO error stops propagating.
		// When no other "error" listener exists, EventEmitter would have thrown;
		// rethrowing from inside emit() reproduces that exact contract.
		const hasOtherListener = process.stdin.listeners("error").some((listener) => listener !== dispatchStdinError);
		if (!hasOtherListener) throw err;
		return;
	}
	for (const subscriber of stdinErrorSubscribers) subscriber(err);
};

function subscribeToStdinErrors(subscriber: (err: Error) => void): void {
	if (stdinErrorSubscribers.size === 0) process.stdin.on("error", dispatchStdinError);
	stdinErrorSubscribers.add(subscriber);
}

function unsubscribeFromStdinErrors(subscriber: (err: Error) => void): void {
	stdinErrorSubscribers.delete(subscriber);
	if (stdinErrorSubscribers.size === 0) process.stdin.removeListener("error", dispatchStdinError);
}

/**
 * Minimal terminal interface for TUI
 */
export interface Terminal {
	// Start the terminal with input and resize handlers
	start(onInput: (data: string) => void, onResize: () => void): void;

	// Stop the terminal and restore state
	stop(): void;

	/**
	 * Drain stdin before exiting to prevent Kitty key release events from
	 * leaking to the parent shell over slow SSH connections.
	 * @param maxMs - Maximum time to drain (default: 1000ms)
	 * @param idleMs - Exit early if no input arrives within this time (default: 50ms)
	 */
	drainInput(maxMs?: number, idleMs?: number): Promise<void>;

	/** Optional for virtual/custom terminals that cannot answer private DECXCPR. */
	queryCursorPosition?(): Promise<CursorPosition | undefined>;
	/** Observe external writes without changing their output policy. */
	observeExternalWrites?(listener: () => void): () => void;

	// Write output to terminal
	write(data: string): void;

	// Get terminal dimensions
	get columns(): number;
	get rows(): number;

	// Whether Kitty keyboard protocol is active
	get kittyProtocolActive(): boolean;

	// Cursor positioning (relative to current position)
	moveBy(lines: number): void; // Move cursor up (negative) or down (positive) by N lines

	// Cursor visibility
	hideCursor(): void; // Hide the cursor
	showCursor(): void; // Show the cursor

	// Clear operations
	clearLine(): void; // Clear current line
	clearFromCursor(): void; // Clear from cursor to end of screen
	clearScreen(): void; // Clear entire screen and move cursor to (0,0)

	// Title operations
	setTitle(title: string): void; // Set terminal window title

	// Progress indicator (OSC 9;4)
	setProgress(active: boolean): void;
}

export interface ProcessTerminalOptions {
	/** Injectable out-of-band tmux cursor source. */
	tmuxExecFile?: TmuxExecFile;
	/**
	 * When set, stdout writes not issued by this terminal are hidden from the
	 * screen while the terminal is started and forwarded to this handler
	 * instead. External writes (console.log, libraries) would otherwise
	 * interleave with frames and desynchronize differential rendering.
	 */
	onExternalStdoutWrite?: (text: string) => void;
	/** Observe actual stderr delivery when a host redirects diagnostics before they reach the terminal. */
	observeExternalStderrWrites?: (listener: () => void) => () => void;
}

const DEFAULT_ESCAPE_TIMEOUT_MS = 50;
const DEFAULT_REMOTE_ESCAPE_TIMEOUT_MS = 100;
const DEFAULT_BURST_WINDOW_MS = 20;
const DEFAULT_SSH_BURST_WINDOW_MS = 100;

/**
 * Resolve how long to wait for the rest of an escape sequence before
 * dispatching a lone ESC as the Escape key. Legacy Alt+key input is ESC plus
 * another byte, so high-latency transports (SSH, the WSL interop pipe) need a
 * longer reassembly window.
 */
export function resolveEscapeTimeoutMs(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): number {
	const configured = Number(env.PI_TUI_ESC_TIMEOUT);
	if (Number.isFinite(configured) && configured > 0) {
		return configured;
	}
	if (env.SSH_CONNECTION || env.SSH_TTY || isWslSession(env, platform)) {
		return DEFAULT_REMOTE_ESCAPE_TIMEOUT_MS;
	}
	return DEFAULT_ESCAPE_TIMEOUT_MS;
}

/**
 * Resolve how long a line break that ends a read with text is held as a possible paste fragment
 * when the terminal sends no bracketed-paste markers. Paste chunks over SSH arrive further apart,
 * so the default window is longer there. `PI_TUI_BURST_WINDOW_MS=0` never holds a line break.
 */
export function resolveBurstWindowMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.PI_TUI_BURST_WINDOW_MS?.trim();
	if (raw !== undefined && raw.length > 0) {
		const configured = Number(raw);
		if (Number.isFinite(configured) && configured >= 0) {
			return configured;
		}
	}
	if (env.SSH_CONNECTION || env.SSH_TTY) {
		return DEFAULT_SSH_BURST_WINDOW_MS;
	}
	return DEFAULT_BURST_WINDOW_MS;
}

/**
 * Real terminal using process.stdin/stdout
 */
export class ProcessTerminal implements Terminal {
	private wasRaw = false;
	private readonly tmuxExecFile?: TmuxExecFile;
	private onExternalStdoutWrite?: (text: string) => void;
	private originalStdoutWrite?: typeof process.stdout.write;
	private rawStdoutWrite?: (data: string) => void;
	private readonly observeExternalStderrWrites: (listener: () => void) => () => void;
	private stopExternalStderrObservation?: () => void;
	private readonly externalWriteObservers = new Set<() => void>();
	private keyboardNegotiationSettled = false;
	private cursorQueryTimedOut = false;
	private cursorQuery?: {
		promise: Promise<CursorPosition | undefined>;
		resolve: (position: CursorPosition | undefined) => void;
		timer: ReturnType<typeof setTimeout>;
		issued: boolean;
		tmuxPane?: string;
		deadline: number;
	};
	private forwardingExternalWrite = false;
	private inputHandler?: (data: string) => void;
	private resizeHandler?: () => void;
	private _kittyProtocolActive = false;
	private _modifyOtherKeysActive = false;
	private keyboardProtocolPushed = false;
	/** DA1 replies owed to keyboard protocol queries. Later DA1 replies answer other queries and are forwarded. */
	private pendingKeyboardProtocolDeviceAttributes = 0;
	private keyboardProtocolNegotiationBuffer = "";
	private discardingPrivateResponse = false;
	private keyboardProtocolBufferFlushTimer?: ReturnType<typeof setTimeout>;
	private stdinBuffer?: StdinBuffer;
	private stdinDataHandler?: (data: string | Buffer) => void;
	private stdinErrorHandler?: (err: Error) => void;
	private stdinErrorHandlerCleanupTimer?: ReturnType<typeof setTimeout>;
	private progressInterval?: ReturnType<typeof setInterval>;
	private writeLogPath = (() => {
		const env = process.env.PI_TUI_WRITE_LOG || "";
		if (!env) return "";
		try {
			if (fs.statSync(env).isDirectory()) {
				const now = new Date();
				const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}_${String(now.getHours()).padStart(2, "0")}-${String(now.getMinutes()).padStart(2, "0")}-${String(now.getSeconds()).padStart(2, "0")}`;
				return path.join(env, `tui-${ts}-${process.pid}.log`);
			}
		} catch {
			// Not an existing directory - use as-is (file path)
		}
		return env;
	})();

	constructor(options?: ProcessTerminalOptions) {
		this.onExternalStdoutWrite = options?.onExternalStdoutWrite;
		this.observeExternalStderrWrites = options?.observeExternalStderrWrites ?? observeProcessStderrWrites;
		this.tmuxExecFile = options?.tmuxExecFile;
	}

	get kittyProtocolActive(): boolean {
		return this._kittyProtocolActive;
	}

	queryCursorPosition(): Promise<CursorPosition | undefined> {
		if (this.cursorQuery) return this.cursorQuery.promise;
		if (!this.inputHandler || this.cursorQueryTimedOut) return Promise.resolve(undefined);
		let resolve!: (position: CursorPosition | undefined) => void;
		const promise = new Promise<CursorPosition | undefined>((settle) => {
			resolve = settle;
		});
		const timer = setTimeout(() => {
			// CPR has no request id: after a timeout a late reply cannot safely be
			// associated with a newer query. Stay fail-closed until the next start.
			this.cursorQueryTimedOut = true;
			this.settleCursorQuery(undefined);
		}, 750);
		this.cursorQuery = {
			promise,
			resolve,
			timer,
			issued: false,
			tmuxPane: process.env.TMUX_PANE,
			deadline: Date.now() + 750,
		};
		this.issueCursorQuery();
		return promise;
	}

	private issueCursorQuery(): void {
		if (!this.keyboardNegotiationSettled || !this.cursorQuery || this.cursorQuery.issued) return;
		this.cursorQuery.issued = true;
		this.rawWrite("\x1b[?6n");
		const pending = this.cursorQuery;
		if (pending?.tmuxPane !== undefined) {
			void queryTmuxCursorPosition(pending.tmuxPane, pending.deadline, this.tmuxExecFile).then((position) => {
				if (this.cursorQuery !== pending) return;
				if (Date.now() >= pending.deadline) this.cursorQueryTimedOut = true;
				this.settleCursorQuery(this.cursorQueryTimedOut ? undefined : position);
			});
		}
	}

	private settleCursorQuery(position: CursorPosition | undefined): void {
		const pending = this.cursorQuery;
		if (!pending) return;
		this.cursorQuery = undefined;
		clearTimeout(pending.timer);
		pending.resolve(position);
	}

	observeExternalWrites(listener: () => void): () => void {
		this.externalWriteObservers.add(listener);
		if (this.inputHandler) {
			this.installExternalStdoutGuard();
			this.installExternalStderrObserver();
		}
		return () => {
			this.externalWriteObservers.delete(listener);
		};
	}

	private noteExternalWrite(): void {
		for (const listener of this.externalWriteObservers) listener();
	}

	private installExternalStderrObserver(): void {
		if (this.stopExternalStderrObservation || this.externalWriteObservers.size === 0) return;
		this.stopExternalStderrObservation = this.observeExternalStderrWrites(() => this.noteExternalWrite());
	}

	private rawWrite(data: string): void {
		if (this.rawStdoutWrite) {
			this.rawStdoutWrite(data);
			return;
		}
		process.stdout.write(data);
	}

	private installExternalStdoutGuard(): void {
		const handler = this.onExternalStdoutWrite;
		if ((!handler && this.externalWriteObservers.size === 0) || this.originalStdoutWrite) {
			return;
		}
		this.originalStdoutWrite = process.stdout.write;
		const rawWrite = process.stdout.write.bind(process.stdout);
		this.rawStdoutWrite = rawWrite;

		process.stdout.write = ((
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
			const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding);
			if (/^\x1b]52;c;(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\x07(?![\s\S])/.test(text)) {
				return rawWrite(text, cb);
			}
			if (!handler || this.forwardingExternalWrite) {
				this.noteExternalWrite();
				rawWrite(text);
				cb?.(null);
				return true;
			}
			this.forwardingExternalWrite = true;
			try {
				handler(text);
			} catch {
				this.noteExternalWrite();
				rawWrite(text);
			} finally {
				this.forwardingExternalWrite = false;
			}
			cb?.(null);
			return true;
		}) as typeof process.stdout.write;
	}

	private removeExternalStdoutGuard(): void {
		if (!this.originalStdoutWrite) {
			return;
		}
		process.stdout.write = this.originalStdoutWrite;
		this.originalStdoutWrite = undefined;
		this.rawStdoutWrite = undefined;
	}

	get modifyOtherKeysActive(): boolean {
		return this._modifyOtherKeysActive;
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.installExternalStdoutGuard();
		this.installExternalStderrObserver();
		this.keyboardNegotiationSettled = !keyboardEnhancementEnabled();
		this.cursorQueryTimedOut = false;
		this.discardingPrivateResponse = false;
		this.inputHandler = onInput;
		this.resizeHandler = onResize;

		// Save previous state and enable raw mode
		this.wasRaw = process.stdin.isRaw || false;
		if (process.stdin.setRawMode) {
			process.stdin.setRawMode(true);
		}
		process.stdin.resume();

		// stdin carries the same hazard as stdout: when the controlling PTY
		// disappears (launcher killed, tmux pane closed, SSH dropped) or this
		// pgrp loses the tty foreground, the next read fails with EIO.
		// `process.stdin` is an EventEmitter, so an unobserved "error" event is
		// rethrown as an uncaught exception that kills the whole agent process.
		if (this.stdinErrorHandlerCleanupTimer) {
			clearTimeout(this.stdinErrorHandlerCleanupTimer);
			this.stdinErrorHandlerCleanupTimer = undefined;
		}
		if (!this.stdinErrorHandler) {
			// Swallow only: the stream stays resumable, so if this pgrp regains
			// the tty foreground the session keeps accepting input.
			this.stdinErrorHandler = () => {};
			subscribeToStdinErrors(this.stdinErrorHandler);
		}

		// Enable bracketed paste mode - terminal will wrap pastes in \x1b[200~ ... \x1b[201~
		this.rawWrite("\x1b[?2004h");

		// Set up resize handler immediately
		process.stdout.on("resize", this.resizeHandler);

		// Refresh terminal dimensions - they may be stale after suspend/resume
		// (SIGWINCH is lost while process is stopped). Unix only, best-effort.
		refreshTerminalDimensions();

		// On Windows, enable ENABLE_VIRTUAL_TERMINAL_INPUT so the console sends
		// VT escape sequences (e.g. \x1b[Z for Shift+Tab) instead of raw console
		// events that lose modifier information. Must run AFTER setRawMode(true)
		// since that resets console mode flags.
		this.enableWindowsVTInput();

		// Query Kitty keyboard protocol and fall back to modifyOtherKeys when DA confirms no Kitty response.
		// See: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
		this.queryAndEnableKittyProtocol();
	}

	/**
	 * Set up StdinBuffer to split batched input into individual sequences.
	 * This ensures components receive single events, making matchesKey/isKeyRelease work correctly.
	 *
	 * Also watches for Kitty protocol response and enables it when detected.
	 * This is done here (after stdinBuffer parsing) rather than on raw stdin
	 * to handle the case where the response arrives split across multiple events.
	 */
	private setupStdinBuffer(): void {
		this.stdinBuffer = new StdinBuffer({
			escapeTimeout: resolveEscapeTimeoutMs(),
			burstWindowMs: resolveBurstWindowMs(),
		});

		// Forward individual sequences to the input handler
		this.stdinBuffer.on("data", (sequence) => {
			if (this.discardingPrivateResponse) {
				if (sequence.startsWith("\x1b")) this.discardingPrivateResponse = false;
				else {
					if (/[\x40-\x7e]/.test(sequence)) this.discardingPrivateResponse = false;
					return;
				}
			}
			const negotiation = this.readKeyboardProtocolNegotiationSequence(sequence);
			if (negotiation === "pending") {
				this.scheduleKeyboardProtocolNegotiationBufferFlush();
				return; // Wait briefly for the rest of a split Kitty response.
			}
			if (negotiation && this.handleKeyboardProtocolNegotiationSequence(negotiation.parsed)) {
				return;
			}

			this.forwardInputSequence(negotiation?.sequence ?? sequence);
		});

		// Re-wrap paste content with bracketed paste markers for existing editor handling
		this.stdinBuffer.on("paste", (content) => {
			if (this.inputHandler) {
				this.inputHandler(`\x1b[200~${content}\x1b[201~`);
			}
		});

		// Handler that pipes stdin data through the buffer
		this.stdinDataHandler = (data: string | Buffer) => {
			this.stdinBuffer!.process(data);
		};
	}

	/**
	 * Query terminal for Kitty keyboard protocol support and enable it if available.
	 *
	 * Kitty's progressive enhancement detection requires requesting the desired
	 * flags before querying them. The trailing DA query is a sentinel supported by
	 * terminals that do not know Kitty keyboard protocol; receiving DA before a
	 * Kitty response enables modifyOtherKeys fallback without a startup timeout.
	 *
	 * The requested flags are:
	 * - 1 = disambiguate escape codes
	 * - 2 = report event types (press/repeat/release)
	 * - 4 = report alternate keys (shifted key, base layout key)
	 */
	private queryAndEnableKittyProtocol(): void {
		this.setupStdinBuffer();
		process.stdin.on("data", this.stdinDataHandler!);
		if (!keyboardEnhancementEnabled()) {
			return;
		}
		if (process.env.TMUX !== undefined || process.env.TMUX_PANE !== undefined) {
			this.enableModifyOtherKeys();
		}
		this.keyboardProtocolPushed = true;
		this.pendingKeyboardProtocolDeviceAttributes += 1;
		this.clearKeyboardProtocolNegotiationBuffer();
		this.rawWrite(KITTY_KEYBOARD_PROTOCOL_QUERY);
	}

	private handleKeyboardProtocolNegotiationSequence(
		negotiationSequence: KeyboardProtocolNegotiationSequence,
	): boolean {
		this.clearKeyboardProtocolNegotiationBuffer();
		if (negotiationSequence.type === "cursor-position") {
			if (this.cursorQuery?.issued && this.cursorQuery.tmuxPane === undefined) {
				const { type: _type, ...position } = negotiationSequence;
				this.settleCursorQuery(position);
			}
			return true;
		}
		if (negotiationSequence.type === "device-attributes") {
			if (this.pendingKeyboardProtocolDeviceAttributes === 0) return false;
			this.pendingKeyboardProtocolDeviceAttributes -= 1;
		}
		this.keyboardNegotiationSettled = true;
		this.issueCursorQuery();
		if (negotiationSequence.type === "kitty-flags") {
			if (negotiationSequence.flags !== 0) {
				this.disableModifyOtherKeys();
				if (!this._kittyProtocolActive) {
					this._kittyProtocolActive = true;
					setKittyProtocolActive(true);
				}
			} else {
				this.enableModifyOtherKeys();
			}
			return true;
		}

		if (!this._kittyProtocolActive) {
			this.enableModifyOtherKeys();
		}
		return true;
	}

	/** Returns the parsed negotiation reply with its full (possibly reassembled) sequence. */
	private readKeyboardProtocolNegotiationSequence(
		sequence: string,
	): { parsed: KeyboardProtocolNegotiationSequence; sequence: string } | "pending" | undefined {
		if (this.keyboardProtocolNegotiationBuffer) {
			const bufferedSequence = this.keyboardProtocolNegotiationBuffer + sequence;
			const negotiationSequence = parseKeyboardProtocolNegotiationSequence(bufferedSequence);
			if (negotiationSequence) {
				this.clearKeyboardProtocolNegotiationBuffer();
				return { parsed: negotiationSequence, sequence: bufferedSequence };
			}
			if (isKeyboardProtocolNegotiationSequencePrefix(bufferedSequence)) {
				this.setKeyboardProtocolNegotiationBuffer(bufferedSequence);
				return "pending";
			}
			this.flushKeyboardProtocolNegotiationBufferAsInput();
		}

		const negotiationSequence = parseKeyboardProtocolNegotiationSequence(sequence);
		if (negotiationSequence) return { parsed: negotiationSequence, sequence };
		if (isKeyboardProtocolNegotiationSequencePrefix(sequence)) {
			this.setKeyboardProtocolNegotiationBuffer(sequence);
			return "pending";
		}
		return undefined;
	}

	private setKeyboardProtocolNegotiationBuffer(sequence: string): void {
		this.clearKeyboardProtocolNegotiationBufferFlushTimer();
		this.keyboardProtocolNegotiationBuffer = sequence;
	}

	private clearKeyboardProtocolNegotiationBuffer(): void {
		this.clearKeyboardProtocolNegotiationBufferFlushTimer();
		this.keyboardProtocolNegotiationBuffer = "";
	}

	private flushKeyboardProtocolNegotiationBufferAsInput(discardTail = false): void {
		if (!this.keyboardProtocolNegotiationBuffer) return;
		const sequence = this.keyboardProtocolNegotiationBuffer;
		this.clearKeyboardProtocolNegotiationBuffer();
		if (/^\x1b\[\?[\d;]*$/.test(sequence)) {
			this.discardingPrivateResponse = discardTail;
			return;
		}
		this.forwardInputSequence(sequence);
	}

	private scheduleKeyboardProtocolNegotiationBufferFlush(): void {
		if (!this.keyboardProtocolNegotiationBuffer || this.keyboardProtocolBufferFlushTimer) return;
		this.keyboardProtocolBufferFlushTimer = setTimeout(() => {
			this.keyboardProtocolBufferFlushTimer = undefined;
			this.flushKeyboardProtocolNegotiationBufferAsInput(true);
		}, KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS);
	}

	private clearKeyboardProtocolNegotiationBufferFlushTimer(): void {
		if (!this.keyboardProtocolBufferFlushTimer) return;
		clearTimeout(this.keyboardProtocolBufferFlushTimer);
		this.keyboardProtocolBufferFlushTimer = undefined;
	}

	private forwardInputSequence(sequence: string): void {
		if (!this.inputHandler) return;
		const isReturn = sequence === "\r" || sequence === APPLE_TERMINAL_ESCAPED_RETURN_SEQUENCE;
		const isAppleTerminal = isReturn && isAppleTerminalSession();
		const shouldDetectNativeShiftEnter = isAppleTerminal || (sequence === "\r" && process.platform === "win32");
		const isShiftPressed = shouldDetectNativeShiftEnter && isNativeModifierPressed("shift");
		const input = isAppleTerminal
			? normalizeAppleTerminalInput(sequence, true, isShiftPressed)
			: normalizeNativeShiftEnterInput(sequence, shouldDetectNativeShiftEnter, isShiftPressed);
		this.inputHandler(input);
	}

	private enableModifyOtherKeys(): void {
		if (this._kittyProtocolActive || this._modifyOtherKeysActive) return;
		this.rawWrite("\x1b[>4;2m");
		this._modifyOtherKeysActive = true;
	}

	private disableModifyOtherKeys(): void {
		if (!this._modifyOtherKeysActive) return;
		this.rawWrite("\x1b[>4;0m");
		this._modifyOtherKeysActive = false;
	}

	/**
	 * On Windows, add ENABLE_VIRTUAL_TERMINAL_INPUT (0x0200) to the stdin
	 * console handle so the terminal sends VT sequences for modified keys
	 * (e.g. \x1b[Z for Shift+Tab). Without this, libuv's ReadConsoleInputW
	 * discards modifier state and Shift+Tab arrives as plain \t.
	 */
	private enableWindowsVTInput(): void {
		if (process.platform !== "win32") return;
		try {
			getNativePlatformHelper()?.enableVirtualTerminalInput?.();
		} catch {
			// Native helper not available — Shift+Tab won't be distinguishable from Tab.
		}
	}

	async drainInput(maxMs = 1000, idleMs = 50): Promise<void> {
		const shouldDisableKittyProtocol = this.keyboardProtocolPushed || this._kittyProtocolActive;
		this.clearKeyboardProtocolNegotiationBuffer();
		if (shouldDisableKittyProtocol) {
			// Disable Kitty keyboard protocol first so any late key releases
			// do not generate new Kitty escape sequences.
			this.rawWrite("\x1b[<u");
			this.keyboardProtocolPushed = false;
			this._kittyProtocolActive = false;
			setKittyProtocolActive(false);
		}
		this.disableModifyOtherKeys();

		const previousHandler = this.inputHandler;
		this.inputHandler = undefined;

		let lastDataTime = Date.now();
		const onData = () => {
			lastDataTime = Date.now();
		};

		process.stdin.on("data", onData);
		const endTime = Date.now() + maxMs;

		try {
			while (true) {
				const now = Date.now();
				const timeLeft = endTime - now;
				if (timeLeft <= 0) break;
				if (now - lastDataTime >= idleMs) break;
				await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, timeLeft)));
			}
		} finally {
			process.stdin.removeListener("data", onData);
			this.inputHandler = previousHandler;
		}
	}

	stop(): void {
		this.settleCursorQuery(undefined);
		this.stopExternalStderrObservation?.();
		this.stopExternalStderrObservation = undefined;
		if (this.clearProgressInterval()) {
			this.rawWrite(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
		}

		// Disable bracketed paste mode
		this.rawWrite("\x1b[?2004l");

		const shouldDisableKittyProtocol = this.keyboardProtocolPushed || this._kittyProtocolActive;
		this.clearKeyboardProtocolNegotiationBuffer();

		// Disable Kitty keyboard protocol if not already done by drainInput()
		if (shouldDisableKittyProtocol) {
			this.rawWrite("\x1b[<u");
			this.keyboardProtocolPushed = false;
			this._kittyProtocolActive = false;
			setKittyProtocolActive(false);
		}
		this.disableModifyOtherKeys();

		// Clean up StdinBuffer
		if (this.stdinBuffer) {
			this.stdinBuffer.destroy();
			this.stdinBuffer = undefined;
		}

		// Remove event handlers
		if (this.stdinDataHandler) {
			process.stdin.removeListener("data", this.stdinDataHandler);
			this.stdinDataHandler = undefined;
		}
		this.inputHandler = undefined;
		if (this.resizeHandler) {
			process.stdout.removeListener("resize", this.resizeHandler);
			this.resizeHandler = undefined;
		}

		// Pause stdin to prevent any buffered input (e.g., Ctrl+D) from being
		// re-interpreted after raw mode is disabled. This fixes a race condition
		// where Ctrl+D could close the parent shell over SSH.
		process.stdin.pause();

		// Restore raw mode state
		if (process.stdin.setRawMode) {
			try {
				process.stdin.setRawMode(this.wasRaw);
			} catch (error) {
				if (!isDeadTerminalError(error)) throw error;
			}
		}

		this.removeExternalStdoutGuard();

		this.scheduleStdinErrorHandlerCleanup();
	}

	private scheduleStdinErrorHandlerCleanup(): void {
		if (!this.stdinErrorHandler || this.stdinErrorHandlerCleanupTimer) return;
		// Keep the guard armed briefly past stop(): a late PTY failure racing
		// the exit path must not crash the process after the TUI tore down.
		const handler = this.stdinErrorHandler;
		this.stdinErrorHandlerCleanupTimer = setTimeout(() => {
			this.stdinErrorHandlerCleanupTimer = undefined;
			if (this.stdinErrorHandler === handler) {
				this.stdinErrorHandler = undefined;
				unsubscribeFromStdinErrors(handler);
			}
		}, STDIN_ERROR_HANDLER_GRACE_MS);
		this.stdinErrorHandlerCleanupTimer.unref();
	}

	write(data: string): void {
		this.rawWrite(data);
		if (this.writeLogPath) {
			try {
				fs.appendFileSync(this.writeLogPath, data, { encoding: "utf8" });
			} catch {
				// Ignore logging errors
			}
		}
	}

	get columns(): number {
		return process.stdout.columns || Number(process.env.COLUMNS) || 80;
	}

	get rows(): number {
		return process.stdout.rows || Number(process.env.LINES) || 24;
	}

	moveBy(lines: number): void {
		if (lines > 0) {
			// Move down
			this.rawWrite(`\x1b[${lines}B`);
		} else if (lines < 0) {
			// Move up
			this.rawWrite(`\x1b[${-lines}A`);
		}
		// lines === 0: no movement
	}

	hideCursor(): void {
		this.rawWrite("\x1b[?25l");
	}

	showCursor(): void {
		this.rawWrite("\x1b[?25h");
	}

	clearLine(): void {
		this.rawWrite("\x1b[K");
	}

	clearFromCursor(): void {
		this.rawWrite("\x1b[J");
	}

	clearScreen(): void {
		this.rawWrite("\x1b[2J\x1b[H"); // Clear screen and move to home (1,1)
	}

	setTitle(title: string): void {
		// OSC 0;title BEL - set terminal window title. Control characters are
		// stripped so a title cannot terminate the OSC early and leak the rest
		// onto the screen.
		const sanitizedTitle = title.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
		this.rawWrite(`\x1b]0;${sanitizedTitle}\x07`);
	}

	setProgress(active: boolean): void {
		if (active) {
			// OSC 9;4;3 - indeterminate progress
			this.rawWrite(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
			if (!this.progressInterval) {
				this.progressInterval = setInterval(() => {
					this.rawWrite(TERMINAL_PROGRESS_ACTIVE_SEQUENCE);
				}, TERMINAL_PROGRESS_KEEPALIVE_MS);
			}
		} else {
			this.clearProgressInterval();
			// OSC 9;4;0 - clear progress
			this.rawWrite(TERMINAL_PROGRESS_CLEAR_SEQUENCE);
		}
	}

	private clearProgressInterval(): boolean {
		if (!this.progressInterval) return false;
		clearInterval(this.progressInterval);
		this.progressInterval = undefined;
		return true;
	}
}
