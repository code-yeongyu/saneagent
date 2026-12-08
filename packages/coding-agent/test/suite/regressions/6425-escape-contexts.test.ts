/**
 * senpi#6425: Esc (`app.interrupt`) does its documented thing in each TUI context and nothing surprising elsewhere.
 * One test per context, each driving the real editor key path of a live InteractiveMode (docs/keybindings.md lists
 * the contexts).
 */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, SessionBeforeCompactEvent } from "../../../src/core/extensions/types.ts";
import { TreeSelectorComponent } from "../../../src/modes/interactive/components/tree-selector.ts";
import { getUserTexts } from "../harness.ts";
import {
	createHoldTool,
	createLiveInteractiveMode,
	disposeLiveModes,
	ENTER,
	ESCAPE,
	type LiveInteractiveMode,
} from "../live-interactive-mode-harness.ts";

afterEach(() => {
	vi.useRealTimers();
	disposeLiveModes();
});

function nextEvent(tui: LiveInteractiveMode, type: string): Promise<Record<string, unknown>> {
	return new Promise((resolve) => {
		const unsubscribe = tui.harness.session.subscribe((event) => {
			if (event.type !== type) return;
			unsubscribe();
			resolve(event as unknown as Record<string, unknown>);
		});
	});
}

/** A session_before_compact handler that holds compaction until released (or aborted), then summarizes. */
function blockingCompaction() {
	let started: () => void = () => {};
	const running = new Promise<void>((resolve) => {
		started = resolve;
	});
	let release: () => void = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const extension = (pi: ExtensionAPI) => {
		pi.on("session_before_compact", async (event: SessionBeforeCompactEvent) => {
			started();
			await Promise.race([
				released,
				new Promise<void>((resolve) => event.signal.addEventListener("abort", () => resolve(), { once: true })),
			]);
			if (event.signal.aborted) return { cancel: true };
			return {
				compaction: {
					summary: "held summary",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
				},
			};
		});
	};
	return { extension, running, release };
}

/** History long enough that a manual /compact has something to summarize; auto-compaction stays off. */
const COMPACTABLE = {
	settings: { compaction: { enabled: false, reserveTokens: 16, keepRecentTokens: 1 } },
};
const WARM_UP = `warm up ${"context ".repeat(200)}`;

async function runTurn(tui: LiveInteractiveMode, text: string): Promise<void> {
	const idle = nextEvent(tui, "agent_idle");
	tui.type(text);
	tui.press(ENTER);
	await idle;
}

describe("senpi#6425 Esc contexts", () => {
	it("in-flight turn: aborts the running turn and starts nothing else", async () => {
		const hold = createHoldTool();
		const tui = await createLiveInteractiveMode({ tools: [hold.tool] });
		tui.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("never reached"),
		]);
		const started = hold.started();
		tui.type("work");
		tui.press(ENTER);
		await started;

		const aborted = nextEvent(tui, "agent_idle");
		tui.press(ESCAPE);
		hold.release();
		await aborted;

		expect(tui.harness.session.isStreaming).toBe(false);
		expect(tui.harness.faux.state.callCount).toBe(1);
		expect(tui.editorText()).toBe("");
	});

	it("queued message: hands the queued text back to the editor unsent and clears the pending region", async () => {
		const hold = createHoldTool();
		const tui = await createLiveInteractiveMode({ tools: [hold.tool] });
		tui.harness.setResponses([
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("never reached"),
		]);
		const started = hold.started();
		tui.type("work");
		tui.press(ENTER);
		await started;
		const queued = tui.nextReturn("prompt");
		tui.type("later");
		tui.press(ENTER);
		await queued;
		expect(tui.pending().some((line) => line.includes("later"))).toBe(true);

		const stopped = tui.nextReturn("stop");
		tui.press(ESCAPE);
		hold.release();
		await stopped;

		expect(tui.editorText()).toBe("later");
		expect(tui.pending()).toEqual([]);
		expect(getUserTexts(tui.harness)).toEqual(["work"]);
		expect(tui.harness.faux.state.callCount).toBe(1);
	});

	it("bash mode: leaves bash mode and clears the command", async () => {
		const tui = await createLiveInteractiveMode();
		tui.type("!ls");
		expect(tui.internals.isBashMode).toBe(true);

		tui.press(ESCAPE);

		expect(tui.internals.isBashMode).toBe(false);
		expect(tui.editorText()).toBe("");
	});

	it("dialog: cancels the dialog, returns focus to the editor, and interrupts nothing", async () => {
		let opened: () => void = () => {};
		const dialogOpen = new Promise<void>((resolve) => {
			opened = resolve;
		});
		let answered: (answer: string | undefined) => void = () => {};
		const answer = new Promise<string | undefined>((resolve) => {
			answered = resolve;
		});
		const tui = await createLiveInteractiveMode({
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.registerCommand("ask", {
						description: "asks a question",
						handler: async (_args, ctx) => {
							const pending = ctx.ui.input("Name?");
							opened();
							answered(await pending);
						},
					});
				},
			],
		});
		tui.type("/ask");
		tui.press(ENTER);
		await dialogOpen;

		tui.press(ESCAPE);

		expect(await answer).toBeUndefined();
		tui.type("draft");
		expect(tui.editorText()).toBe("draft");
		expect(tui.harness.faux.state.callCount).toBe(0);
	});

	it("compaction running: aborts the compaction", async () => {
		const compaction = blockingCompaction();
		const tui = await createLiveInteractiveMode({ ...COMPACTABLE, extensionFactories: [compaction.extension] });
		tui.harness.setResponses([fauxAssistantMessage("warm up answer")]);
		await runTurn(tui, WARM_UP);
		tui.type("/compact");
		tui.press(ENTER);
		await compaction.running;
		const ended = nextEvent(tui, "compaction_end");

		tui.press(ESCAPE);

		expect((await ended).aborted).toBe(true);
		await tui.harness.session.waitForIdle();
		expect(tui.harness.session.isCompacting).toBe(false);
		expect(tui.harness.sessionManager.countCompactions()).toBe(0);
	});

	it("after compaction resumes queued messages: interrupts the resumed turn", async () => {
		const compaction = blockingCompaction();
		const hold = createHoldTool();
		const tui = await createLiveInteractiveMode({
			...COMPACTABLE,
			tools: [hold.tool],
			extensionFactories: [compaction.extension],
		});
		tui.harness.setResponses([
			fauxAssistantMessage("warm up answer"),
			fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("never reached"),
		]);
		await runTurn(tui, WARM_UP);
		tui.type("/compact");
		tui.press(ENTER);
		await compaction.running;
		const held = tui.nextReturn("reserveQueuedInputOrder");
		tui.type("resume me");
		tui.press(ENTER);
		await held;
		expect(tui.pending().some((line) => line.includes("resume me"))).toBe(true);

		const resumed = hold.started();
		compaction.release();
		await resumed;
		const idle = nextEvent(tui, "agent_idle");
		tui.press(ESCAPE);
		hold.release();
		await idle;

		expect(tui.harness.session.isStreaming).toBe(false);
		expect(tui.harness.faux.state.callCount).toBe(2);
	});

	it("idle with an empty editor: a double Esc opens the session tree", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const tui = await createLiveInteractiveMode();
		tui.harness.setResponses([fauxAssistantMessage("answer")]);
		await runTurn(tui, "hello");
		// The tree selector mounts asynchronously: wait for the call the double Esc makes to settle.
		const mode = tui.internals as unknown as { showTreeSelector: () => Promise<void> };
		const showTreeSelector = mode.showTreeSelector.bind(mode);
		const shown = new Promise<void>((resolve) => {
			mode.showTreeSelector = () => showTreeSelector().finally(resolve);
		});

		tui.press(ESCAPE);
		vi.advanceTimersByTime(100);
		tui.press(ESCAPE);
		await shown;

		expect(tui.internals.editorContainer.children.some((child) => child instanceof TreeSelectorComponent)).toBe(true);
	});

	it("idle with a draft: keeps the draft and starts or aborts nothing", async () => {
		const tui = await createLiveInteractiveMode();
		tui.type("keep me");

		tui.press(ESCAPE);
		tui.press(ESCAPE);

		expect(tui.editorText()).toBe("keep me");
		expect(tui.internals.editorContainer.children.some((child) => child instanceof TreeSelectorComponent)).toBe(
			false,
		);
		expect(tui.harness.faux.state.callCount).toBe(0);
	});
});
