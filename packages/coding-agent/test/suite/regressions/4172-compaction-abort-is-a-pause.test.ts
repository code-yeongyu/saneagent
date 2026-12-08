/**
 * senpi#4172: a compaction that stops the running turn to rebuild the context is a pause, not a failure. The aborted
 * assistant message names compaction as its owner, keeps a neutral text, persists that provenance for replay, and
 * renders as a status line rather than an error.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, expect, it } from "vitest";
import { createAssistantRenderDescriptors } from "../../../src/modes/interactive/components/assistant-render-descriptors.ts";
import type { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { replayAssistantTools } from "../../../src/modes/interactive/replay-assistant-tools.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
beforeAll(() => initTheme("dark"));
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

it("a compaction that stops the running turn leaves a pause, not an error", async () => {
	const harness = await createHarness({
		models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
		settings: { compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 2 } },
		fauxStreamOptions: { tokensPerSecond: 1 },
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", async (event) => ({
					compaction: {
						summary: "summary",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			},
		],
	});
	harnesses.push(harness);
	harness.sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: Date.now() - 2 });
	harness.sessionManager.appendMessage(fauxAssistantMessage("earlier answer", { timestamp: Date.now() - 1 }));
	await harness.session.refreshContext();
	harness.setResponses([fauxAssistantMessage("a long answer that is still streaming ".repeat(20))]);
	const streaming = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "message_update" && event.message.role === "assistant") {
				unsubscribe();
				resolve();
			}
		});
	});

	const prompt = harness.session.prompt("start a long answer");
	await streaming;
	await harness.session.compact();
	await prompt.catch(() => undefined);

	const ended = harness
		.eventsOfType("message_end")
		.map((event) => event.message)
		.filter(
			(message): message is AssistantMessage => message.role === "assistant" && message.stopReason === "aborted",
		);
	expect(ended).toEqual([
		expect.objectContaining({
			abortSource: "compaction",
			errorMessage: "Paused to compact the conversation",
		}),
	]);
	const persisted = (await harness.sessionManager.getEntries()).flatMap((entry) =>
		entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "aborted"
			? [entry.message]
			: [],
	);
	expect(persisted).toEqual([expect.objectContaining({ abortSource: "compaction" })]);
	const kinds = createAssistantRenderDescriptors(ended[0] as AssistantMessage, {
		expanded: false,
		hiddenThinkingLabel: "",
		hideThinkingBlock: false,
		hasToolCalls: false,
	}).map((descriptor) => descriptor.kind);
	expect(kinds).toContain("status-text");
	expect(kinds).not.toContain("error-text");
});

it("a tool call the compaction pause left unrun replays as not run, not as a failed tool", () => {
	const paused: AssistantMessage = {
		...fauxAssistantMessage(""),
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } }],
		stopReason: "aborted",
		abortSource: "compaction",
		errorMessage: "Paused to compact the conversation",
	};
	const results: Array<{ text: string; isError: boolean }> = [];
	replayAssistantTools(paused, {
		expanded: false,
		addMessage: () => undefined,
		addChild: () => undefined,
		pending: new Map(),
		createTool: () =>
			({
				setExpanded: () => undefined,
				updateResult: (result: { content: Array<{ text: string }>; isError: boolean }) =>
					results.push({ text: result.content[0]?.text ?? "", isError: result.isError }),
			}) as unknown as ToolExecutionComponent,
	});
	expect(results).toEqual([{ text: "Not run: paused to compact the conversation.", isError: false }]);
});
