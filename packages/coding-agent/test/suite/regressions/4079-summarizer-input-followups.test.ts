import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxOverflowError } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	boundSummarizationInput,
	estimateTotalTokens,
	summarizationHistoryBudget,
} from "../../../src/core/compaction/overflow-retry.ts";
import { serializeSummarizationInput } from "../../../src/core/compaction/summarization-input-text.ts";
import { createHarness, type Harness } from "../harness.ts";

/**
 * senpi#4079 follow-ups of the bounded summarizer input: the fit check weighs CJK text like the bound does, and a
 * `bashExecution` request that alone is over the budget is cut like a user request.
 */
const CONTEXT_WINDOW = 20_000;
const MAX_TOKENS = 4_000;
const CJK_RUN = /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/gu;

/** A provider whose tokenizer counts a CJK character as about three prose characters. */
function providerInputTokens(context: TranscriptContext): number {
	let chars = 0;
	const add = (text: string) => {
		chars += text.length + 2 * (text.match(CJK_RUN)?.length ?? 0);
	};
	for (const message of context.messages) {
		if (typeof message.content === "string") add(message.content);
		else
			for (const block of message.content) {
				if (block.type === "text") add(block.text);
				else if (block.type === "thinking") add(block.thinking);
				else add(JSON.stringify(block));
			}
	}
	return Math.ceil(chars / 4);
}

function isSummaryRequest(context: TranscriptContext): boolean {
	const last = context.messages.at(-1);
	if (last?.role !== "user") return false;
	const text =
		typeof last.content === "string"
			? last.content
			: last.content.map((block) => ("text" in block ? block.text : "")).join("");
	return text.includes("<conversation>");
}

describe("#4079 summarizer input follow-ups", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("#given a Korean history that fits by characters but not by tokens #when it is compacted #then the first summary request already fits", async () => {
		// given: by chars/4 the serialized history fits with the output budget; weighted for CJK it does not
		const harness = await createHarness({
			models: [{ id: "small-window", contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS }],
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		harnesses.push(harness);
		const model = harness.getModel();
		let timestamp = 1;
		for (let turn = 0; turn < 30; turn++) {
			harness.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `${"한국어 세션 기록 ".repeat(150)} 질문 ${turn}` }],
				timestamp: timestamp++,
			});
			harness.sessionManager.appendMessage({
				...fauxAssistantMessage(`answer ${turn}`, { timestamp: timestamp++ }),
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
		}
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		let rejectedSummaries = 0;
		let acceptedSummaries = 0;
		harness.faux.setResponses(
			Array.from({ length: 12 }, () => (context: TranscriptContext, options: { maxTokens?: number } | undefined) => {
				const summary = isSummaryRequest(context);
				if (providerInputTokens(context) + (options?.maxTokens ?? MAX_TOKENS) > CONTEXT_WINDOW) {
					if (summary) rejectedSummaries += 1;
					return fauxOverflowError("faux", "Your input exceeds the context window of this model.");
				}
				if (summary) acceptedSummaries += 1;
				return fauxAssistantMessage(summary ? "summary" : "continued after compaction");
			}),
		);

		// when
		await harness.session.compact();

		// then
		expect(acceptedSummaries).toBeGreaterThan(0);
		expect(rejectedSummaries).toBe(0);
	});

	it("#given a Korean previous summary that fits by characters but not by tokens #when the session is compacted again #then the first summary request already fits", async () => {
		// given: by chars/4 the previous summary plus the ten summarized messages fit with the output budget; weighted for
		// CJK they do not (the eleventh turn is the one compaction keeps)
		const harness = await createHarness({
			models: [{ id: "small-window", contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 5_000 } },
		});
		harnesses.push(harness);
		const model = harness.getModel();
		harness.sessionManager.appendCompaction("한".repeat(8_000), null, 30_000);
		let timestamp = 1;
		for (let turn = 0; turn < 11; turn++) {
			harness.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "a".repeat(4_000) }],
				timestamp: timestamp++,
			});
			harness.sessionManager.appendMessage({
				...fauxAssistantMessage(`answer ${turn}`, { timestamp: timestamp++ }),
				api: model.api,
				provider: model.provider,
				model: model.id,
			});
		}
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
		let rejectedSummaries = 0;
		let acceptedSummaries = 0;
		harness.faux.setResponses(
			Array.from({ length: 12 }, () => (context: TranscriptContext, options: { maxTokens?: number } | undefined) => {
				const summary = isSummaryRequest(context);
				if (providerInputTokens(context) + (options?.maxTokens ?? MAX_TOKENS) > CONTEXT_WINDOW) {
					if (summary) rejectedSummaries += 1;
					return fauxOverflowError("faux", "Your input exceeds the context window of this model.");
				}
				if (summary) acceptedSummaries += 1;
				return fauxAssistantMessage(summary ? "summary" : "continued after compaction");
			}),
		);

		// when
		await harness.session.compact();

		// then
		expect(acceptedSummaries).toBeGreaterThan(0);
		expect(rejectedSummaries).toBe(0);
	});

	it("#given a bashExecution request that alone is over the budget #when the input is bounded #then its output is cut so the input fits", () => {
		// given
		const request: AgentMessage = {
			role: "bashExecution",
			command: "cat huge.log",
			output: `log ${"z".repeat(200_000)}`,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 0,
		};
		const budget = summarizationHistoryBudget(8_000, 100);

		// when
		const bounded = boundSummarizationInput([request], 8_000, 100);

		// then
		expect(bounded).toHaveLength(1);
		const kept = bounded[0];
		expect(kept?.role).toBe("bashExecution");
		if (kept?.role !== "bashExecution") return;
		expect(kept.command).toBe("cat huge.log");
		expect(kept.output).toMatch(/^log z+\n\n\[\.\.\. \d+ more characters truncated\]$/);
		expect(estimateTotalTokens(bounded)).toBeLessThanOrEqual(budget);
	});

	it("#given history dropped before the request and tool steps dropped inside the turn #when the input is serialized #then each gap is marked where it is", () => {
		// given: a request the bound cuts, two old messages before it and two dropped steps after it
		const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 });
		const reply = (text: string): AgentMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "faux",
			provider: "faux",
			model: "faux",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		});
		const request = user(`the request ${"q".repeat(200_000)}`);
		const [cut] = boundSummarizationInput([request], 8_000, 100);
		if (cut === undefined) throw new Error("the bound returned nothing");
		const tail = reply("last step");
		const source = [
			user("old question"),
			reply("old answer"),
			request,
			reply("first step"),
			reply("second step"),
			tail,
		];

		// when
		const text = serializeSummarizationInput(source, [cut, tail]);

		// then
		expect(text).toMatch(
			/^<omitted-history messages="2" \/>\n\n\[User\]: the request q+\n\n\[\.\.\. \d+ more characters truncated\]\n\n<omitted-history messages="2" \/>\n\n\[Assistant\]: last step$/,
		);
	});
});
