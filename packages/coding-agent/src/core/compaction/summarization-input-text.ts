import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm } from "../messages.ts";
import { summarizationInputOrigin } from "./overflow-retry.ts";
import { serializeConversation } from "./utils.ts";

/** The marker a summary request carries where `count` messages of the source were left out. */
function omittedMarker(count: number): string {
	return `<omitted-history messages="${count}" />`;
}

/**
 * Serializes the bounded summary input `kept`, taken from `source` in order, with a marker at each place messages
 * were left out (senpi#4079). The bound drops old history before the latest request and, inside one long turn, the
 * turn's oldest tool steps after it, so one marker at the start would misplace the second gap. A request the bound cut
 * stands at the place of the message it was cut from.
 */
export function serializeSummarizationInput(source: readonly AgentMessage[], kept: readonly AgentMessage[]): string {
	const parts: string[] = [];
	let run: AgentMessage[] = [];
	let omitted = 0;
	let next = 0;
	const flushRun = () => {
		if (run.length === 0) return;
		const text = serializeConversation(convertToLlm(run));
		if (text) parts.push(text);
		run = [];
	};
	for (const message of source) {
		const candidate = kept[next];
		if (candidate !== undefined && summarizationInputOrigin(candidate) === message) {
			if (omitted > 0) {
				flushRun();
				parts.push(omittedMarker(omitted));
				omitted = 0;
			}
			run.push(candidate);
			next += 1;
		} else {
			omitted += 1;
		}
	}
	flushRun();
	if (omitted > 0) parts.push(omittedMarker(omitted));
	return parts.join("\n\n");
}
