import { stripVTControlCharacters } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Container, TUI } from "@earendil-works/pi-tui";
import { afterEach, expect, it } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#3968: session body reads became async, and the session hands its events to listeners without awaiting them.
// A message_end whose handler awaits a body read (here the branch read behind the thinking-drop notice) must still
// finish rendering before the next event renders, and the live transcript keeps the order a replay shows.

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const FIRST = "first answer from the assistant";
const SECOND = "second answer from the assistant";
const NOTICE = "Anthropic dropped 2 thinking blocks";

function droppedThinking(message: AssistantMessage): AssistantMessage {
	return {
		...message,
		diagnostics: [
			{
				type: "anthropic_input_transformations",
				timestamp: message.timestamp,
				details: {
					transformations: [
						{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
						{ type: "thinking_dropped", path: "messages.3.content.0", reason: "prefix_binding_mismatch" },
					],
				},
			},
		],
	};
}

function interactiveMode(harness: Harness) {
	const runtime = Object.assign(Object.create(AgentSessionRuntime.prototype), { _session: harness.session });
	const mode = new InteractiveMode(runtime);
	const ui = new TUI(new VirtualTerminal(120, 40));
	Reflect.set(mode, "ui", ui);
	Reflect.set(mode, "isInitialized", true);
	Reflect.set(mode, "getMarkdownTransformers", () => []);
	const chat = Reflect.get(mode, "chatContainer");
	if (!(chat instanceof Container)) throw new TypeError("Expected the real transcript container");
	cleanups.push(() => {
		chat.dispose();
		ui.stop();
	});
	return { mode, text: () => chat.render(120).map(stripVTControlCharacters).join("\n") };
}

it("renders a message_end that awaits a body read before the next event, in the order a replay shows", async () => {
	initTheme("dark");
	const harness = await createHarness({
		persistSession: true,
		settings: { smoothStreaming: false, showCacheMissNotices: true },
	});
	cleanups.push(harness.cleanup);
	const first = droppedThinking({ ...fauxAssistantMessage(FIRST), timestamp: 1 });
	const second: AssistantMessage = { ...fauxAssistantMessage(SECOND), timestamp: 2 };
	harness.sessionManager.appendMessage({ role: "user", content: "start", timestamp: 0 });
	harness.sessionManager.appendMessage(first);
	harness.sessionManager.appendMessage(second);

	// The listener the interactive mode subscribes, delivered to the way the session emits: one call per event,
	// none awaited before the next.
	const live = interactiveMode(harness);
	const listeners: Array<(event: AgentSessionEvent) => unknown> = [];
	const subscribe = harness.session.subscribe.bind(harness.session);
	Reflect.set(harness.session, "subscribe", (listener: (event: AgentSessionEvent) => unknown) => {
		listeners.push(listener);
		return subscribe(listener);
	});
	Reflect.apply(Reflect.get(live.mode, "subscribeToAgent"), live.mode, []);
	const listener = listeners.at(-1);
	if (listener === undefined) throw new Error("the interactive mode did not subscribe");
	const delivered = [
		{ type: "message_start", message: first },
		{ type: "message_end", message: first },
		{ type: "message_start", message: second },
		{ type: "message_end", message: second },
	].map((event) => listener(event as AgentSessionEvent));
	await Promise.all(delivered);

	const liveText = live.text();
	expect(liveText.indexOf(FIRST)).toBeGreaterThanOrEqual(0);
	expect(liveText.indexOf(NOTICE)).toBeGreaterThan(liveText.indexOf(FIRST));
	expect(liveText.indexOf(SECOND)).toBeGreaterThan(liveText.indexOf(NOTICE));

	const replay = interactiveMode(harness);
	await Reflect.apply(Reflect.get(replay.mode, "renderInitialMessages"), replay.mode, []);
	const replayText = replay.text();
	expect(replayText.indexOf(SECOND)).toBeGreaterThan(replayText.indexOf(FIRST));
	expect(replayText.indexOf(FIRST)).toBeGreaterThanOrEqual(0);
});
