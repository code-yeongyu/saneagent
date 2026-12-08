/**
 * A real InteractiveMode over a real faux-provider AgentSession, rendered into a VirtualTerminal and driven by
 * terminal key input (senpi#6425). Startup steps that touch the host (signal handlers, stderr capture, tool
 * downloads) are skipped; the component tree, the key handlers, the submit handler, the extension binding with the
 * TUI's own UI context, the agent subscription and the main input loop are the shipped ones.
 */
import { join } from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Component, Container, TUI } from "@earendil-works/pi-tui";
import { setCapabilities } from "@earendil-works/pi-tui";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

export const ESCAPE = "\x1b";
export const ENTER = "\r";

/** The InteractiveMode members the live harness drives; all of them are the shipped implementation. */
interface LiveModeInternals {
	isInitialized: boolean;
	renderer: TUI;
	editor: Component & { getText(): string; setText(text: string): void };
	defaultEditor: Component;
	documentContainer: Container;
	pendingMessagesContainer: Container;
	statusContainer: Container;
	editorContainer: Container;
	isBashMode: boolean;
	setupKeyHandlers(): void;
	setupEditorSubmitHandler(): void;
	rebindCurrentSession(options?: { renderBeforeBind?: boolean }): Promise<void>;
	run(): Promise<void>;
}

/** A tool that blocks inside the turn until the test releases it, so "a turn is running" is a held state. */
export interface HoldTool {
	readonly tool: AgentTool;
	/** Resolves when the next call of the tool has started. */
	started(): Promise<void>;
	/** Lets the oldest running call finish. */
	release(): void;
}

export function createHoldTool(): HoldTool {
	const startWaiters: Array<() => void> = [];
	const gates: Array<() => void> = [];
	return {
		tool: {
			name: "hold",
			label: "Hold",
			description: "Blocks until the test releases it",
			parameters: Type.Object({}),
			execute: async () => {
				startWaiters.shift()?.();
				await new Promise<void>((resolve) => gates.push(resolve));
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		},
		started: () => new Promise<void>((resolve) => startWaiters.push(resolve)),
		release: () => gates.shift()?.(),
	};
}

export interface LiveInteractiveMode {
	readonly harness: Harness;
	readonly mode: InteractiveMode;
	readonly internals: LiveModeInternals;
	/** Types text into the focused component through the terminal, as keystrokes would arrive. */
	type(text: string): void;
	/** Sends one key sequence (e.g. {@link ESCAPE}, {@link ENTER}) through the terminal. */
	press(key: string): void;
	/** Runs the runtime's rebind callback, which a session replacement or reload runs to repaint the session. */
	rebind(): Promise<void>;
	/**
	 * Resolves once the next call of a session method returns and its caller has resumed: after `prompt` a queued
	 * send is queued and painted; after `stop` the Esc handler has restored queued input to the editor; after
	 * `reserveQueuedInputOrder` a send typed during compaction is held in the compaction queue and painted.
	 */
	nextReturn(method: "prompt" | "stop" | "reserveQueuedInputOrder"): Promise<void>;
	/** The transcript region (delivered messages and tool rows), ANSI stripped. */
	transcript(): string[];
	/** The pending region (queued input waiting for delivery), ANSI stripped. */
	pending(): string[];
	editorText(): string;
	dispose(): void;
}

const live: LiveInteractiveMode[] = [];

/** Builds and binds a live interactive mode; call {@link disposeLiveModes} in `afterEach`. */
export async function createLiveInteractiveMode(options: HarnessOptions = {}): Promise<LiveInteractiveMode> {
	setCapabilities({ images: null, trueColor: false, hyperlinks: false });
	initTheme("dark", false);
	const harness = await createHarness(options);
	const terminal = new VirtualTerminal(100, 40);
	let rebind: (() => Promise<void>) | undefined;
	const runtime = {
		session: harness.session,
		services: { agentDir: join(harness.tempDir, "agent") },
		setBeforeSessionInvalidate: () => {},
		setRebindSession: (callback: () => Promise<void>) => {
			rebind = callback;
		},
	} as unknown as AgentSessionRuntime;
	const mode = new InteractiveMode(runtime, { terminal });
	const internals = mode as unknown as LiveModeInternals;
	for (const component of [
		internals.documentContainer,
		internals.pendingMessagesContainer,
		internals.statusContainer,
		internals.editorContainer,
	])
		internals.renderer.addChild(component);
	internals.renderer.setFocus(internals.editor);
	internals.renderer.start();
	internals.isInitialized = true;
	await internals.rebindCurrentSession();
	internals.setupKeyHandlers();
	internals.setupEditorSubmitHandler();
	// init() returns at once (isInitialized), so run() goes straight to its startup notices and the main input loop.
	void internals.run();
	const render = (component: Component) =>
		component
			.render(100)
			.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd())
			.filter((line) => line.length > 0);
	const handle: LiveInteractiveMode = {
		harness,
		mode,
		internals,
		type: (text) => {
			for (const character of text) terminal.sendInput(character);
		},
		press: (key) => terminal.sendInput(key),
		nextReturn: (method) =>
			new Promise<void>((resolve) => {
				const session = harness.session as unknown as Record<string, (...args: unknown[]) => unknown>;
				const original = session[method];
				if (original === undefined) throw new Error(`AgentSession has no ${method}()`);
				const resumed = () => setImmediate(resolve);
				session[method] = (...args: unknown[]) => {
					session[method] = original;
					const result = original.apply(harness.session, args);
					Promise.resolve(result).then(resumed, resumed);
					return result;
				};
			}),
		rebind: async () => {
			if (rebind === undefined) throw new Error("InteractiveMode registered no rebind callback");
			await rebind();
		},
		transcript: () => render(internals.documentContainer),
		pending: () => render(internals.pendingMessagesContainer),
		editorText: () => internals.editor.getText(),
		dispose: () => {
			internals.renderer.stop();
			harness.cleanup();
		},
	};
	live.push(handle);
	return handle;
}

export function disposeLiveModes(): void {
	for (const handle of live.splice(0)) handle.dispose();
}
