import type { JsonObject } from "@earendil-works/pi-ai";
import { type AcpSessionUpdate, MAX_AGENT_MESSAGE_CHARS } from "../acp/protocol.ts";
import {
	answerReply,
	dataReply,
	knownReply,
	ordinaryNarration,
	rejectReply,
	type ReplyDecision,
	terminalFinal,
} from "./protocol.ts";

function validTokens(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** One admitted session's matching updates. Only the open entry retains its bytes. */
export function collectAttempt(names: ReadonlySet<string>) {
	let units = 0;
	let overflow = false;
	let discarded = false;
	let eligibleUnits = 0;
	let input = 0;
	let output = 0;
	let id: string | undefined;
	let seenMessage = false;
	let anonymous = false;
	let ambiguous = false;
	let previousEntries = false;
	let chunks: string[] = [];
	return {
		get overflow() {
			return overflow;
		},
		get usage() {
			return { input, output };
		},
		discard(): void {
			discarded = true;
			chunks = [];
		},
		update(update: AcpSessionUpdate): void {
			if (update.sessionUpdate === "usage_update") {
				if (validTokens(update._meta?.promptTokens)) input = update._meta.promptTokens;
				if (validTokens(update._meta?.completionTokens)) output = update._meta.completionTokens;
				return;
			}
			if (update.sessionUpdate !== "agent_message_chunk" || overflow) return;
			const text = update.content?.text;
			units += typeof text === "string" ? text.length : 0;
			if (units > MAX_AGENT_MESSAGE_CHARS) {
				overflow = true;
				chunks = [];
				return;
			}
			if (discarded) return;
			const eligible =
				typeof text === "string" &&
				(update.content?.type === "text" ||
					(update.content !== undefined && update.content !== null && !Object.hasOwn(update.content, "type")));
			if (eligible) eligibleUnits += text.length;
			if (names.size === 0) {
				if (eligible && text.length > 0) chunks.push(text);
				return;
			}
			const next = update.messageId;
			const absent = !Object.hasOwn(update, "messageId");
			if ((!absent && (typeof next !== "string" || next.trim().length === 0)) || !eligible) ambiguous = true;
			if (seenMessage) {
				if (anonymous !== absent) ambiguous = true;
				if (!anonymous && next !== id) {
					previousEntries = true;
					if (!ambiguous && !ordinaryNarration(chunks.join(""), names)) ambiguous = true;
					chunks = [];
				}
			}
			seenMessage = true;
			anonymous = absent;
			id = typeof next === "string" ? next : undefined;
			if (!ambiguous && eligible && text.length > 0) chunks.push(text);
		},
		settle(mask: (args: JsonObject) => JsonObject): ReplyDecision {
			if (eligibleUnits === 0) return rejectReply("empty");
			if (ambiguous) return rejectReply("ambiguous_entries");
			const text = chunks.join("");
			if (names.size === 0) return text.trim().length > 0 ? answerReply(text) : rejectReply("empty");
			if (anonymous) return dataReply(text, names);
			if (previousEntries) return terminalFinal(text);
			return knownReply(text, names, mask);
		},
	};
}
