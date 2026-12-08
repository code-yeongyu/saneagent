import { isAsciiWhitespace, ScalarScanner } from "../stream-utils.ts";
import type { DetectorContext, DetectorMatch, StreamDetector } from "../types.ts";
import { type LeakContextKind, StreamContextTracker } from "./leak-context.ts";
import { CandidateParser, type ControlToken, type TokenFamily } from "./token-grammar.ts";

export type { LeakContextKind } from "./leak-context.ts";

const MAX_RUN_GAP_WHITESPACE = 32;
const GAP_TRACK_CAP = 33;
const RUN_THRESHOLD_START = 3;
const RUN_THRESHOLD_NORMAL = 4;
const RUN_THRESHOLD_QUOTATION = 8;
const EVIDENCE_TTL_CHARS = 2048;
const NO_PAYLOAD_OFFSET = -1;

/**
 * Special-token names that are also ordinary markup elements: HTML `<s>` (strikethrough) and SVG
 * `<mask>`. Their opening form is markup. A closing form that closes a recent opening (within
 * EVIDENCE_TTL_CHARS, opened outside quotation, not one of a whitespace-only run of openers) is
 * markup. A quoted `</mask>` is a documented example. Every other closing form counts, so a leaked
 * `</s>` EOS run fires in prose and, at the quotation threshold, inside a fence (senpi#3880).
 */
const MARKUP_COLLIDING_SGML_NAMES: ReadonlySet<string> = new Set(["s", "mask"]);
const QUOTED_EXAMPLE_SGML_NAMES: ReadonlySet<string> = new Set(["mask"]);

export interface PendingControlEvidence {
	readonly tokenId: string;
	readonly family: TokenFamily;
	readonly startOffset: number;
	readonly endOffset: number;
	readonly quotationLike: boolean;
	readonly gapLength: number;
	readonly firstPayloadOffset: number;
	readonly expiresAtOffset: number;
}

interface TokenRun {
	readonly tokenId: string;
	readonly family: TokenFamily;
	readonly context: LeakContextKind;
	readonly firstStartOffset: number;
	count: number;
}

export interface ControlLeakState {
	scanner: ScalarScanner;
	parser: CandidateParser;
	tracker: StreamContextTracker;
	run: TokenRun | null;
	whitespaceOnlySinceToken: boolean;
	whitespaceSinceToken: number;
	pendingEvidence: PendingControlEvidence | undefined;
	/** Every evidence pending at some point of the current delta, oldest first, so a collapse can see its own (senpi#3883). */
	deltaEvidence: PendingControlEvidence[];
	latched: DetectorMatch | null;
	/** Stream offset just past the token that completed the latched run, the leak's event (senpi#3883). */
	latchedAt: number;
	currentOffset: number;
	openMarkup: Map<string, number[]>;
	markupRunTokenId: string | null;
}

function thresholdFor(context: LeakContextKind): number {
	if (context === "start") {
		return RUN_THRESHOLD_START;
	}
	if (context === "quotation") {
		return RUN_THRESHOLD_QUOTATION;
	}
	return RUN_THRESHOLD_NORMAL;
}

function setEvidence(state: ControlLeakState, evidence: PendingControlEvidence, replacesPending: boolean): void {
	state.pendingEvidence = evidence;
	if (replacesPending && state.deltaEvidence.length > 0)
		state.deltaEvidence[state.deltaEvidence.length - 1] = evidence;
	else state.deltaEvidence.push(evidence);
}

function noteNonWhitespace(state: ControlLeakState, offset: number): void {
	const evidence = state.pendingEvidence;
	if (evidence !== undefined && evidence.firstPayloadOffset === NO_PAYLOAD_OFFSET) {
		setEvidence(state, { ...evidence, gapLength: state.whitespaceSinceToken, firstPayloadOffset: offset }, true);
	}
}

function processGround(state: ControlLeakState, value: string, offset: number): void {
	if (value.length === 1 && isAsciiWhitespace(value.charCodeAt(0))) {
		if (state.whitespaceSinceToken < GAP_TRACK_CAP) {
			state.whitespaceSinceToken += 1;
		}
	} else {
		state.whitespaceOnlySinceToken = false;
		state.markupRunTokenId = null;
		noteNonWhitespace(state, offset);
	}
	state.tracker.observeGround(value);
}

function processReject(state: ControlLeakState, text: string, startOffset: number): void {
	state.whitespaceOnlySinceToken = false;
	state.markupRunTokenId = null;
	noteNonWhitespace(state, startOffset);
	state.tracker.observeText(text);
}

function isCollidingMarkup(state: ControlLeakState, token: ControlToken, context: LeakContextKind): boolean {
	if (token.family !== "sgml") {
		return false;
	}
	const closing = token.name.startsWith("/");
	const name = (closing ? token.name.slice(1) : token.name).toLowerCase();
	if (!MARKUP_COLLIDING_SGML_NAMES.has(name)) {
		return false;
	}
	const credits = (state.openMarkup.get(name) ?? []).filter((end) => token.startOffset - end <= EVIDENCE_TTL_CHARS);
	state.openMarkup.set(name, credits);
	if (!closing) {
		if (context !== "quotation" && state.markupRunTokenId !== token.tokenId) {
			credits.push(token.endOffset);
		}
		state.markupRunTokenId = token.tokenId;
		return true;
	}
	if (credits.length > 0) {
		credits.pop();
		return true;
	}
	return context === "quotation" && QUOTED_EXAMPLE_SGML_NAMES.has(name);
}

function processToken(state: ControlLeakState, token: ControlToken): void {
	const context = state.tracker.classify(token.startOffset);
	if (isCollidingMarkup(state, token, context)) {
		const runTokenId = state.markupRunTokenId;
		processReject(state, token.text, token.startOffset);
		state.markupRunTokenId = runTokenId;
		return;
	}
	state.markupRunTokenId = null;
	noteNonWhitespace(state, token.startOffset);
	const run = state.run;
	if (
		run !== null &&
		run.tokenId === token.tokenId &&
		state.whitespaceOnlySinceToken &&
		state.whitespaceSinceToken <= MAX_RUN_GAP_WHITESPACE
	) {
		run.count += 1;
	} else {
		state.run = {
			tokenId: token.tokenId,
			family: token.family,
			context,
			firstStartOffset: token.startOffset,
			count: 1,
		};
	}
	setEvidence(
		state,
		{
			tokenId: token.tokenId,
			family: token.family,
			startOffset: token.startOffset,
			endOffset: token.endOffset,
			quotationLike: context === "quotation",
			gapLength: 0,
			firstPayloadOffset: NO_PAYLOAD_OFFSET,
			expiresAtOffset: token.endOffset + EVIDENCE_TTL_CHARS,
		},
		false,
	);
	state.whitespaceSinceToken = 0;
	state.whitespaceOnlySinceToken = true;
	state.tracker.observeText(token.text);
	const active = state.run;
	// DSML envelopes contain ordinary payload between markers, so they need not form a contiguous token run.
	if (
		active !== null &&
		((active.family === "dsml" && active.context !== "quotation") || active.count >= thresholdFor(active.context))
	) {
		state.latched = {
			rule: "control-token-leak",
			reason: `${active.count}x ${active.tokenId} run in ${active.context} context`,
			anomalyStartOffset: active.firstStartOffset,
			garbageStartOffset: active.firstStartOffset,
			detail: {
				tokenId: active.tokenId,
				family: active.family,
				occurrences: active.count,
				context: active.context,
			},
		};
		state.latchedAt = token.endOffset;
	}
}

/** The evidence that was pending when the stream reached `offset` (a collapse event inside the current delta). */
export function evidenceAt(state: ControlLeakState, offset: number): PendingControlEvidence | undefined {
	return state.deltaEvidence.findLast((evidence) => evidence.endOffset <= offset);
}

/**
 * Whether control evidence makes a collapse a control-token leak. Only unquoted angle-bracket control tokens count: a
 * bracket label (`[MASK]`) or a token quoted in code is an annotation or an example, not a leak (senpi#3883). The
 * evidence age is judged at the collapse event, so every split of the same text gets the same answer.
 */
export function corroboratesControlLeak(
	evidence: PendingControlEvidence,
	collapseMatchAnomalyStartOffset: number,
	collapseEventOffset: number,
): boolean {
	if (evidence.quotationLike || evidence.family === "bracket") {
		return false;
	}
	if (collapseEventOffset > evidence.expiresAtOffset) {
		return false;
	}
	if (evidence.firstPayloadOffset === NO_PAYLOAD_OFFSET) {
		return false;
	}
	if (evidence.gapLength > MAX_RUN_GAP_WHITESPACE) {
		return false;
	}
	return evidence.firstPayloadOffset === collapseMatchAnomalyStartOffset;
}

export function createControlLeakDetector(): StreamDetector<ControlLeakState> {
	return {
		createState: () => ({
			scanner: new ScalarScanner(),
			parser: new CandidateParser(),
			tracker: new StreamContextTracker(),
			run: null,
			whitespaceOnlySinceToken: true,
			whitespaceSinceToken: 0,
			pendingEvidence: undefined,
			deltaEvidence: [],
			latched: null,
			latchedAt: 0,
			currentOffset: 0,
			openMarkup: new Map(),
			markupRunTokenId: null,
		}),
		checkDelta: (state: ControlLeakState, delta: string, ctx: DetectorContext) => {
			if (state.latched !== null) {
				return state.latched;
			}
			state.deltaEvidence = state.pendingEvidence === undefined ? [] : [state.pendingEvidence];
			for (const entry of state.scanner.push(delta)) {
				for (const outcome of state.parser.feed(entry.value, entry.startOffset)) {
					if (outcome.kind === "ground") {
						processGround(state, outcome.value, outcome.offset);
					} else if (outcome.kind === "reject") {
						processReject(state, outcome.text, outcome.startOffset);
					} else {
						// Tool arguments carry markup (HTML for show_html_page, XML, JSX), so an angle-bracket
						// tag there is payload, including DSML examples. `<|...|>` and `[UPPER]` leaks still count
						// because they would be written to disk by the tool (omo#10789).
						if (ctx.source === "tool" && (outcome.token.family === "sgml" || outcome.token.family === "dsml")) {
							processReject(state, outcome.token.text, outcome.token.startOffset);
						} else {
							processToken(state, outcome.token);
						}
					}
				}
				if (state.latched !== null) {
					break;
				}
			}
			state.currentOffset = state.scanner.offset;
			return state.latched;
		},
		flush: (state: ControlLeakState) => state.latched,
	};
}
