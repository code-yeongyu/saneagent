/**
 * The agent's handoff block (`Ask: ... - wanted: ... For you: ... Now: ... Next: ...`, or the GPT presets'
 * `... You need: ... Now: ... Next: ...`) as a separable, typed part of an assistant reply (senpi#4077). The TUI
 * folds it into one muted line (senpi#3323) and the JSON and RPC `message_end` records carry it as `handoffs`,
 * so every client can show it collapsed. It is derived from the reply text, never persisted: the transcript
 * keeps the text as written, and a session recorded earlier yields the same blocks. The labels stay English by
 * prompt contract (`HANDOFF_LANGUAGE_RULE`), so they are matched literally; the slot contents are any language.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";

export type HandoffShape = "claude" | "gpt";

/** One block; a slot the block leaves empty is absent. */
export interface HandoffBlock {
	/** `claude`: `Ask:` [`wanted:`] `For you:` `Now:` `Next:`; `gpt`: an outcome sentence, then `You need:` `Now:` `Next:`. */
	readonly shape: HandoffShape;
	/** The block exactly as written (one trimmed paragraph), shown when the fold is open. */
	readonly block: string;
	readonly ask?: string;
	readonly wanted?: string;
	readonly forYou?: string;
	/** GPT shape: the sentence before `You need:`. */
	readonly outcome?: string;
	readonly youNeed?: string;
	/**
	 * What the reader needs, kept as answer text while the block is folded: the `For you:` slot, or for the GPT
	 * shape the outcome followed by the `You need:` slot.
	 */
	readonly answer?: string;
	readonly now?: string;
	readonly next?: string;
}

/** A block found in an assistant message, with the index of the text part that holds it. */
export interface MessageHandoffBlock extends HandoffBlock {
	readonly contentIndex: number;
}

export type TextSegment = { readonly kind: "text"; readonly text: string };
export type HandoffSegment = { readonly kind: "handoff" } & HandoffBlock;
export type AssistantTextSegment = TextSegment | HandoffSegment;

type Slots = { readonly [K in Exclude<keyof HandoffBlock, "shape" | "block">]?: string | undefined };

const LABEL = /(?:\*{1,2})?\b(Ask|wanted|For you|You need|Now|Next)(?:\*{1,2})?\s*[:\uFF1A](?:\*{1,2})?/gu;
/**
 * The two label sequences the prompts produce, matched exactly so a paragraph that merely uses some of
 * these words ("You need: Node 22. Now: run install. Next: run tests.") stays prose.
 */
const CLAUDE_SHAPES = ["Ask,wanted,For you,Now,Next", "Ask,For you,Now,Next"];
const GPT_SHAPE = "You need,Now,Next";

type LabelHit = { readonly label: string; readonly start: number; readonly end: number };

function labelsOf(paragraph: string): LabelHit[] {
	return [...paragraph.matchAll(LABEL)].map((match) => ({
		label: match[1] ?? "",
		start: match.index ?? 0,
		end: (match.index ?? 0) + match[0].length,
	}));
}

function slot(paragraph: string, hits: readonly LabelHit[], label: string): string | undefined {
	const at = hits.findIndex((hit) => hit.label === label);
	if (at < 0) return undefined;
	const start = hits[at]?.end ?? 0;
	const end = hits[at + 1]?.start ?? paragraph.length;
	const text = paragraph.slice(start, end).trim().replace(/\s+-$/u, "");
	return text === "" ? undefined : text;
}

/** Drops empty slots, so a block serializes the same over JSON and CBOR (no `undefined` fields on the wire). */
function present(slots: Slots): Slots {
	return Object.fromEntries(Object.entries(slots).filter(([, value]) => value !== undefined));
}

function parseHandoff(paragraph: string): HandoffSegment | undefined {
	const hits = labelsOf(paragraph);
	const shape = hits.map((hit) => hit.label).join(",");
	const lead = paragraph.slice(0, hits[0]?.start ?? 0).trim();
	const now = slot(paragraph, hits, "Now");
	const next = slot(paragraph, hits, "Next");
	if (CLAUDE_SHAPES.includes(shape)) {
		if (lead !== "") return undefined;
		const forYou = slot(paragraph, hits, "For you");
		const ask = slot(paragraph, hits, "Ask");
		const wanted = slot(paragraph, hits, "wanted");
		return {
			kind: "handoff",
			shape: "claude",
			block: paragraph,
			...present({ ask, wanted, forYou, answer: forYou, now, next }),
		};
	}
	if (shape !== GPT_SHAPE || lead === "") return undefined;
	const youNeed = slot(paragraph, hits, "You need");
	const answer = youNeed === undefined ? lead : `${lead} ${youNeed}`;
	return {
		kind: "handoff",
		shape: "gpt",
		block: paragraph,
		...present({ outcome: lead, youNeed, answer, now, next }),
	};
}

/**
 * Splits an assistant text into prose and handoff blocks. A block is one paragraph (blank-line
 * separated) whose labels are exactly `Ask:` [`wanted:`] `For you:` `Now:` `Next:` with nothing before `Ask:`,
 * or an outcome sentence followed by exactly `You need:` `Now:` `Next:`; a paragraph inside a code fence never
 * counts. Text with no block comes back as one text segment. A block still streaming stays text until its
 * `Next:` arrives, then folds.
 */
export function splitHandoffBlocks(text: string): readonly AssistantTextSegment[] {
	const paragraphs = text.split(/\n[ \t]*\n/u);
	const segments: AssistantTextSegment[] = [];
	let prose: string[] = [];
	let inFence = false;
	const flush = () => {
		const joined = prose.join("\n\n").trim();
		if (joined !== "") segments.push({ kind: "text", text: joined });
		prose = [];
	};
	for (const paragraph of paragraphs) {
		const fences = paragraph.match(/^\s*(?:```|~~~)/gmu)?.length ?? 0;
		const handoff = !inFence && fences === 0 ? parseHandoff(paragraph.trim()) : undefined;
		if (fences % 2 === 1) inFence = !inFence;
		if (!handoff) {
			prose.push(paragraph);
			continue;
		}
		flush();
		segments.push(handoff);
	}
	flush();
	return segments;
}

/**
 * The finished handoff blocks of an assistant message's visible text parts, in order; empty when it has none.
 * Model-only text (`audience: "model"`) never holds one a reader sees, so it is skipped.
 */
export function findHandoffBlocks(message: AssistantMessage): readonly MessageHandoffBlock[] {
	return message.content.flatMap((part, contentIndex) => {
		if (part.type !== "text" || part.audience === "model") return [];
		return splitHandoffBlocks(part.text.trim()).flatMap((segment) => {
			if (segment.kind !== "handoff") return [];
			const { kind: _kind, ...block } = segment;
			return [{ ...block, contentIndex }];
		});
	});
}
