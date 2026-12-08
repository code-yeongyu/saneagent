import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../../src/index.ts";
import { createHarness, type Harness } from "../harness.ts";

// oh-my-openagent#9570: a task child's brief is its session's first user message. Every compaction path must keep
// that message verbatim in the compacted context, exactly once, however far outside the kept window it lies.
const BRIEF = "Task brief: trace the live frame owner and report file:line evidence for every claim.";

type CompactionInternals = {
	_runAutoCompaction: (reason: "overflow" | "threshold", willRetry: boolean) => Promise<boolean>;
	_runPrePromptCompaction: (
		lastAssistant: undefined,
		skipAbortedCheck: boolean,
		reason: "pre_prompt",
	) => Promise<boolean>;
};

type CompactionPath = "manual" | "threshold" | "overflow" | "pre_prompt";

const summarizeInExtension: ExtensionFactory = (pi) => {
	pi.on("session_before_compact", (event) => ({
		compaction: {
			summary: `summary of ${event.reason}`,
			firstKeptEntryId: event.preparation.firstKeptEntryId,
			tokensBefore: event.preparation.tokensBefore,
		},
	}));
};

function isBrief(message: AgentMessage): boolean {
	if (message.role !== "user") return false;
	const { content } = message;
	return typeof content === "string"
		? content === BRIEF
		: content.length === 1 && content[0]?.type === "text" && content[0].text === BRIEF;
}

async function briefCopies(harness: Harness): Promise<{ projected: number; live: number }> {
	return {
		projected: (await harness.sessionManager.buildSessionContext()).messages.filter(isBrief).length,
		live: harness.agent.state.messages.filter(isBrief).length,
	};
}

async function compactionCount(harness: Harness): Promise<number> {
	return (await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction").length;
}

async function runCompaction(harness: Harness, path: CompactionPath): Promise<void> {
	const internals = harness.session as unknown as CompactionInternals;
	const before = await compactionCount(harness);
	if (path === "manual") await harness.session.compact();
	else if (path === "pre_prompt") await internals._runPrePromptCompaction(undefined, true, "pre_prompt");
	else await internals._runAutoCompaction(path, path === "overflow");
	expect(await compactionCount(harness)).toBe(before + 1);
}

describe("oh-my-openagent#9570: compaction keeps the session's first user message", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it.each<CompactionPath>(["manual", "threshold", "overflow", "pre_prompt"])(
		"keeps the brief verbatim exactly once across repeated %s compactions",
		async (path) => {
			// Given: a brief followed by later turns, with a kept window too small to reach the brief.
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [summarizeInExtension],
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("working on it"),
				fauxAssistantMessage("still working"),
				fauxAssistantMessage("more progress"),
				fauxAssistantMessage("nearly there"),
			]);
			await harness.session.prompt(BRIEF);
			await harness.session.prompt("wake: check the workspace");

			// When: the session compacts, keeps working, and compacts again.
			await runCompaction(harness, path);
			const afterFirst = await briefCopies(harness);
			await harness.session.prompt("steer: fix your black screen");
			await harness.session.prompt("recall: those memories align");
			await runCompaction(harness, path);

			// Then: the brief survives each compaction verbatim, once in the projection and once in the live context.
			expect(afterFirst).toEqual({ projected: 1, live: 1 });
			expect(await briefCopies(harness)).toEqual({ projected: 1, live: 1 });
		},
	);

	it("keeps the brief through a retain-none turn_end handoff", async () => {
		// Given: an extension that replaces the whole context with a handoff at the first turn end.
		let handled = false;
		const requests: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("turn_end", () => {
						if (handled) return;
						handled = true;
						return {
							entries: [{ type: "compaction", summary: "exact handoff", firstKeptEntryId: null }],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("discarded response"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("continued");
			},
		]);

		// When: the brief's turn ends and the handoff commits.
		await harness.session.prompt(BRIEF);

		// Then: the continued request and the stored context still carry the brief once.
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain(BRIEF);
		expect(requests[0]).not.toContain("discarded response");
		expect(await briefCopies(harness)).toEqual({ projected: 1, live: 1 });
	});

	it("refuses to continue rather than drop a brief larger than the context window", async () => {
		// Given: a first prompt that alone exceeds the window, and a turn that stops for length.
		const oversizedBrief = "x".repeat(5000);
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [summarizeInExtension],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("completed response"),
		]);

		// When: the length stop asks for compaction and a retry.
		await harness.session.prompt(oversizedBrief).catch(() => undefined);

		// Then: the brief is never dropped, and no request is retried with the brief missing.
		const contexts = [(await harness.sessionManager.buildSessionContext()).messages, harness.agent.state.messages];
		for (const messages of contexts) {
			expect(
				messages.filter(
					(message) => message.role === "user" && JSON.stringify(message.content).includes(oversizedBrief),
				),
			).toHaveLength(1);
		}
		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.getLastAssistantText()).not.toBe("completed response");
	});
});
