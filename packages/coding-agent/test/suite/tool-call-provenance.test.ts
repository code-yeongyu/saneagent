import { Container, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test } from "vitest";
import type { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import type { ToolOutputMode } from "../../src/modes/interactive/components/tool-execution-types.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { ToolCallProvenance } from "../../src/modes/interactive/tool-call-provenance.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

type InteractiveModePrototype = {
	handleEvent(this: Record<string, unknown>, event: object): Promise<void>;
	createToolExecutionComponent(
		this: ProvenanceContext,
		toolName: string,
		toolCallId: string,
		args: unknown,
	): ToolExecutionComponent;
};

type ProvenanceContext = {
	toolCallProvenance: ToolCallProvenance;
	toolOutputMode: ToolOutputMode;
	isInitialized: boolean;
	chrome: undefined;
	settingsManager: {
		getShowImages(): boolean;
		getImageWidthCells(): number;
	};
	sessionManager: {
		getSessionId(): string;
		getCwd(): string;
	};
	session: {
		getAllTools(): Array<{ name: string; sourceInfo: { source: string } }>;
		getToolDefinition(name: string): undefined;
		resolveToolCallName(name: string): string;
	};
	ui: TUI;
	isRegisteredToolTrustedBuiltIn(toolName: string): boolean;
	getRegisteredToolDefinition(toolName: string, trustedBuiltIn: boolean | undefined): undefined;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrototype;

function createContext() {
	let sessionId = "session-a";
	let currentSource = "builtin";
	const context: ProvenanceContext = {
		toolCallProvenance: new ToolCallProvenance(),
		toolOutputMode: "atomic",
		isInitialized: true,
		chrome: undefined,
		settingsManager: {
			getShowImages: () => false,
			getImageWidthCells: () => 60,
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => process.cwd(),
		},
		session: {
			getAllTools: () => [{ name: "eval", sourceInfo: { source: currentSource } }],
			getToolDefinition: () => undefined,
			resolveToolCallName: (name) => name,
		},
		ui: { requestRender: () => {} } as TUI,
		isRegisteredToolTrustedBuiltIn: Reflect.get(InteractiveMode.prototype, "isRegisteredToolTrustedBuiltIn"),
		getRegisteredToolDefinition: Reflect.get(InteractiveMode.prototype, "getRegisteredToolDefinition"),
	};
	const live = Object.assign(context, {
		footer: { invalidate: () => {} },
		pendingTools: new Map<string, ToolExecutionComponent>(),
		chatContainer: new Container(),
		handleToolExecutionStart: () => {},
		createToolExecutionComponent: interactiveModePrototype.createToolExecutionComponent,
		toolArgsReveal: { flush: () => false },
	});
	return {
		context,
		live,
		/** Runs the real `tool_execution_start` handling, which is where provenance is recorded. */
		start(toolCallId: string, toolName: string) {
			return interactiveModePrototype.handleEvent.call(live as unknown as Record<string, unknown>, {
				type: "tool_execution_start",
				toolCallId,
				toolName,
				args: { summary: "Inspect" },
			});
		},
		setCurrentSource(source: string) {
			currentSource = source;
		},
		setSessionId(id: string) {
			sessionId = id;
		},
	};
}

function renderEval(component: ToolExecutionComponent): string {
	component.updateResult({
		content: [],
		details: { toolCalls: Array.from({ length: 7 }, () => ({})) },
		isError: false,
	});
	return stripAnsi(component.render(80).join("\n"));
}

describe("interactive tool-call provenance", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("captures live builtin trust on a streaming card and keeps it across a registry reload", async () => {
		const { context, live, start, setCurrentSource } = createContext();
		const streaming = interactiveModePrototype.createToolExecutionComponent.call(context, "eval", "call-1", {});
		live.pendingTools.set("call-1", streaming);

		await start("call-1", "eval");

		expect(renderEval(streaming)).toContain("7 calls");
		setCurrentSource("local");
		const rebuilt = interactiveModePrototype.createToolExecutionComponent.call(context, "eval", "call-1", {
			summary: "Inspect",
		});
		expect(renderEval(rebuilt)).toContain("7 calls");
		streaming.dispose();
		rebuilt.dispose();
	});

	test("keeps the built-in renderer for a resumed built-in call outside atomic mode", () => {
		const { context } = createContext();
		context.toolOutputMode = "collapsed";
		context.session.getAllTools = () => [{ name: "bash", sourceInfo: { source: "builtin" } }];

		const historical = interactiveModePrototype.createToolExecutionComponent.call(context, "bash", "old-bash", {
			command: "ls -la",
		});

		expect(stripAnsi(historical.render(80).join("\n"))).toContain("$ ls -la");
		historical.dispose();
	});

	test("defaults uncaptured historical calls to untrusted even when a builtin now owns the name", () => {
		const { context } = createContext();
		const historical = interactiveModePrototype.createToolExecutionComponent.call(context, "eval", "old-call", {
			title: "Inspect",
		});

		expect(renderEval(historical)).not.toContain("7 calls");
	});

	test("does not promote a removed same-name extension call to builtin trust", async () => {
		const { context, start, setCurrentSource } = createContext();
		setCurrentSource("local");
		await start("extension-call", "eval");

		setCurrentSource("builtin");
		const rebuilt = interactiveModePrototype.createToolExecutionComponent.call(context, "eval", "extension-call", {
			title: "Inspect",
		});

		expect(renderEval(rebuilt)).not.toContain("7 calls");
	});

	test("namespaces identical call ids by session", async () => {
		const { context, live, start, setCurrentSource, setSessionId } = createContext();
		setCurrentSource("local");
		await start("shared-call", "eval");

		live.pendingTools.clear();
		setSessionId("session-b");
		setCurrentSource("builtin");
		await start("shared-call", "eval");

		setSessionId("session-a");
		const sessionA = interactiveModePrototype.createToolExecutionComponent.call(context, "eval", "shared-call", {});
		setSessionId("session-b");
		const sessionB = interactiveModePrototype.createToolExecutionComponent.call(context, "eval", "shared-call", {});

		expect(renderEval(sessionA)).not.toContain("7 calls");
		expect(renderEval(sessionB)).toContain("7 calls");
	});
});
