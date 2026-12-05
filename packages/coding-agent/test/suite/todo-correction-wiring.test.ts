import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import type { Static } from "typebox";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	clonePhases,
	DEFAULT_INIT_PHASE,
	getLatestPhasesFromBranchEntries,
	getTodoWidgetLines,
	type TodoPhase,
	type TodoToolDetails,
} from "../../src/core/extensions/builtin/todotools/state.ts";
import { registerTodoTool, TODO_PARAMS_SCHEMA } from "../../src/core/extensions/builtin/todotools/tools/todo.ts";
import { discoverAndLoadExtensions } from "../../src/core/extensions/loader.ts";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
	ToolRenderContext,
} from "../../src/core/extensions/types.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const TODO_EXTENSION_PATH = fileURLToPath(
	new URL("../../src/core/extensions/builtin/todotools/index.ts", import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
type TodoParams = Static<typeof TODO_PARAMS_SCHEMA>;

beforeAll(() => initTheme("dark"));

async function createHarnessWithTodoExtension(): Promise<Harness> {
	const extensionsResult = await discoverAndLoadExtensions([TODO_EXTENSION_PATH], REPO_ROOT, REPO_ROOT);
	return createHarness({ resourceLoader: createTestResourceLoader({ extensionsResult }) });
}

function getLatestTodoResult(harness: Harness) {
	const results = harness.session.messages.filter(
		(message) => message.role === "toolResult" && message.toolName === "todo",
	);
	const result = results[results.length - 1];
	if (result?.role !== "toolResult") throw new Error("Expected a todo tool result");
	return result;
}

function responsesForTodo(params: Record<string, unknown>, finalText = "done") {
	return [
		fauxAssistantMessage([fauxToolCall("todo", params as JsonObject)], { stopReason: "toolUse" }),
		fauxAssistantMessage(finalText),
	];
}

async function captureTodoTool(initialPhases: TodoPhase[] = []) {
	let capturedTool: ToolDefinition<typeof TODO_PARAMS_SCHEMA> | undefined;
	let currentPhases = clonePhases(initialPhases);
	const mockPi = {
		registerTool(tool: ToolDefinition<typeof TODO_PARAMS_SCHEMA>) {
			capturedTool = tool;
		},
		appendEntry() {},
	} as Pick<ExtensionAPI, "registerTool" | "appendEntry"> as ExtensionAPI;
	registerTodoTool(mockPi, {
		getCurrentPhases: () => clonePhases(currentPhases),
		setCurrentPhases: (phases) => {
			currentPhases = clonePhases(phases);
		},
		getCurrentAsk: () => undefined,
		setCurrentAsk: () => {},
		syncWidget: () => {},
	});
	if (!capturedTool) throw new Error("Expected todo tool to be registered");
	return {
		tool: capturedTool,
		getCurrentPhases: () => clonePhases(currentPhases),
		context: { sessionManager: { getSessionFile: () => undefined } } as unknown as ExtensionContext,
	};
}

function schemaDescription(schema: unknown): string | undefined {
	if (typeof schema !== "object" || schema === null || !("description" in schema)) return undefined;
	return typeof schema.description === "string" ? schema.description : undefined;
}

function renderContext(args: TodoParams, isError = false): ToolRenderContext<unknown, TodoParams> {
	return {
		args,
		toolCallId: "todo-correction-render",
		invalidate: () => {},
		lastComponent: undefined,
		state: undefined,
		cwd: REPO_ROOT,
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError,
		spinnerFrame: undefined,
	};
}

describe("todo correction wiring", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("advertises explicit operation and exact-reference schema guidance without auto-correction", () => {
		expect(schemaDescription(TODO_PARAMS_SCHEMA.properties.op)).toBe(
			"Operation to perform. Required: always pass it explicitly.",
		);
		expect(schemaDescription(TODO_PARAMS_SCHEMA.properties.list)).toBe("Phased task list for init");
		expect(schemaDescription(TODO_PARAMS_SCHEMA.properties.task)).toBe(
			"Exact task text copied from the previous todo result",
		);
		expect(schemaDescription(TODO_PARAMS_SCHEMA.properties.phase)).toBe(
			"Exact phase name copied from the previous todo result",
		);
		expect(schemaDescription(TODO_PARAMS_SCHEMA.properties.items)).toBe("Task texts to append");
		expect(JSON.stringify(TODO_PARAMS_SCHEMA).toLowerCase()).not.toContain("auto-correct");
	});

	it("normalizes omitted init and append aliases through the agent loop", async () => {
		const harness = await createHarnessWithTodoExtension();
		harnesses.push(harness);
		harness.setResponses([
			...responsesForTodo({
				list: [
					{ phase: "Foundation", items: ["Survey code"] },
					{ phase: "Verification", items: ["Run checks"] },
				],
			}),
			...responsesForTodo({ op: "append", phase: "Foundation", append: ["Write tests"] }),
		]);

		await harness.session.prompt("initialize");
		const initResult = getLatestTodoResult(harness);
		const initDetails = initResult.details as TodoToolDetails;
		expect(initResult.isError).not.toBe(true);
		expect(getMessageText(initResult).startsWith('[auto-corrected] "op" was missing; interpreted as "init"')).toBe(
			true,
		);
		expect(initDetails.op).toBe("init");
		expect(initDetails.corrections).toHaveLength(1);
		expect(initDetails.phases).toEqual([
			{ name: "Foundation", tasks: [{ content: "Survey code", status: "in_progress" }] },
			{ name: "Verification", tasks: [{ content: "Run checks", status: "pending" }] },
		]);

		await harness.session.prompt("append");
		const appendResult = getLatestTodoResult(harness);
		expect(getMessageText(appendResult).startsWith('[auto-corrected] "append" was used as an items alias')).toBe(
			true,
		);
		expect((appendResult.details as TodoToolDetails).phases[0]?.tasks).toEqual([
			{ content: "Survey code", status: "in_progress" },
			{ content: "Write tests", status: "pending" },
		]);
	});

	it("throws unrecoverable errors through the loop while preserving the current state and rendered recovery text", async () => {
		const harness = await createHarnessWithTodoExtension();
		harnesses.push(harness);
		harness.setResponses([
			...responsesForTodo({ op: "init", items: ["Do not deploy API to production"] }),
			...responsesForTodo({ op: "done", task: "Deploy API to production" }),
		]);

		await harness.session.prompt("initialize");
		const currentPhases = getLatestPhasesFromBranchEntries(await harness.sessionManager.getBranch());
		await harness.session.prompt("complete paraphrase");

		const result = getLatestTodoResult(harness);
		const text = getMessageText(result);
		expect(result.isError).toBe(true);
		expect(text).toContain('Task "Deploy API to production" not found');
		expect(text).toContain('Did you mean "Do not deploy API to production"?');
		expect(text).toContain("Remaining items (1):");
		expect(getLatestPhasesFromBranchEntries(await harness.sessionManager.getBranch())).toEqual(currentPhases);

		const { tool } = await captureTodoTool();
		if (!tool.renderResult) throw new Error("Expected todo result renderer");
		const errorResult = {
			content: [{ type: "text" as const, text }],
			details: {},
		} as unknown as AgentToolResult<TodoToolDetails>;
		const rendered = stripAnsi(
			tool
				.renderResult(
					errorResult,
					{ expanded: false, isPartial: false },
					theme,
					renderContext({ op: "done", task: "Deploy API to production" }, true),
				)
				.render(160)
				.join("\n"),
		);
		expect(rendered).toContain('Task "Deploy API to production" not found');
	});

	it("throws normalization errors without changing the accessor state", async () => {
		const initialPhases: TodoPhase[] = [
			{ name: "Tasks", tasks: [{ content: "Stable task", status: "in_progress" }] },
		];
		const { tool, getCurrentPhases, context } = await captureTodoTool(initialPhases);
		if (!tool.execute) throw new Error("Expected todo execute");

		await expect(
			tool.execute(
				"blank-target",
				{ op: "done", task: " " } as TodoParams,
				undefined,
				undefined,
				context as ExtensionToolContext,
			),
		).rejects.toThrow('Blank "task": pass the exact task text, or omit the field entirely for a bulk operation.');
		expect(getCurrentPhases()).toEqual(initialPhases);
	});

	it("renders all corrected-init phases while the widget remains limited to the active phase", async () => {
		const { tool } = await captureTodoTool();
		if (!tool.renderResult) throw new Error("Expected todo result renderer");
		const phases: TodoPhase[] = [
			{ name: "Foundation", tasks: [{ content: "Survey code", status: "in_progress" }] },
			{ name: "Verification", tasks: [{ content: "Run checks", status: "pending" }] },
		];
		const result = {
			content: [{ type: "text" as const, text: "summary" }],
			details: { op: "init" as const, phases, storage: "memory" as const },
		} satisfies { content: { type: "text"; text: string }[]; details: TodoToolDetails };
		const args = {
			list: [
				{ phase: "Foundation", items: ["Survey code"] },
				{ phase: "Verification", items: ["Run checks"] },
			],
		} as TodoParams;

		const rendered = stripAnsi(
			tool
				.renderResult(result, { expanded: false, isPartial: false }, theme, renderContext(args))
				.render(160)
				.join("\n"),
		);
		expect(rendered).toContain("I. Foundation");
		expect(rendered).toContain("II. Verification");
		expect(rendered).toContain("[ ] Run checks");
		expect(getTodoWidgetLines(phases)).toEqual(["Todo", "Foundation", "[•] Survey code"]);
	});

	it("renders fuzzy-corrected drops when the raw task text no longer literally exists", async () => {
		const { tool } = await captureTodoTool();
		if (!tool.renderResult) throw new Error("Expected todo result renderer");
		const result = {
			content: [{ type: "text" as const, text: "summary" }],
			details: {
				op: "drop" as const,
				phases: [
					{ name: "Planning", tasks: [{ content: "Deploy API", status: "abandoned" as const }] },
					{ name: "Verification", tasks: [{ content: "Continue", status: "in_progress" as const }] },
				],
				storage: "memory" as const,
				corrections: [
					'[auto-matched] task " deploy api " -> "Deploy API": pass the exact text from the previous todo result next time',
				],
			},
		} satisfies { content: { type: "text"; text: string }[]; details: TodoToolDetails };

		const rendered = stripAnsi(
			tool
				.renderResult(
					result,
					{ expanded: false, isPartial: false },
					theme,
					renderContext({ op: "drop", task: " deploy api " }),
				)
				.render(160)
				.join("\n"),
		);
		expect(rendered).toContain("I. Planning");
		expect(rendered).toContain("II. Verification");
		expect(rendered).toContain("[•] Continue");
	});
});

describe("todo unwraps a list wrapped one level too deep (#5148)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	const canonical = [
		{ phase: "Foundation", items: ["Survey code"] },
		{ phase: "Verification", items: ["Run checks"] },
	];
	const expectedPhases = [
		{ name: "Foundation", tasks: [{ content: "Survey code", status: "in_progress" }] },
		{ name: "Verification", tasks: [{ content: "Run checks", status: "pending" }] },
	];

	async function runInit(list: unknown) {
		const harness = await createHarnessWithTodoExtension();
		harnesses.push(harness);
		harness.setResponses(responsesForTodo({ op: "init", list }));
		await harness.session.prompt("initialize");
		return getLatestTodoResult(harness);
	}

	it.each([
		["canonical list (unchanged)", canonical],
		["one nested array", [canonical]],
		["one inner array per phase", canonical.map((phase) => [phase])],
		["object wrapper", { list: canonical }],
		["object wrapper around a nested array", { list: [canonical] }],
	])("initializes the same phases from the %s", async (_shape, list) => {
		const result = await runInit(list);

		expect(result.isError).not.toBe(true);
		expect((result.details as TodoToolDetails).phases).toEqual(expectedPhases);
	});

	it.each([
		["a mixed array of phases and arrays", [canonical[0], [canonical[1]]]],
		["a wrapper with extra keys", { list: canonical, extra: true }],
		["a wrapper around an empty list", [[]]],
	])("still rejects %s", async (_shape, list) => {
		const result = await runInit(list);

		expect(result.isError).toBe(true);
	});
});

describe("todo normalizes near-canonical shapes before validation (#5332)", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function runTodo(params: Record<string, unknown>) {
		const harness = await createHarnessWithTodoExtension();
		harnesses.push(harness);
		harness.setResponses(responsesForTodo(params));
		await harness.session.prompt("initialize");
		return getLatestTodoResult(harness);
	}

	function phaseNames(result: ReturnType<typeof getLatestTodoResult>): string[] {
		return ((result.details as TodoToolDetails).phases ?? []).map((phase) => phase.name);
	}

	it("initializes the issue shape's nested phases as top-level phases", async () => {
		const result = await runTodo({
			op: "init",
			list: [
				{
					phase: "Plan",
					items: [
						{ phase: "Setup", items: ["Survey code"] },
						{ phase: "Verify", items: ["Run tests"] },
					],
				},
			],
		});

		expect(result.isError).not.toBe(true);
		expect((result.details as TodoToolDetails).phases).toEqual([
			{ name: "Setup", tasks: [{ content: "Survey code", status: "in_progress" }] },
			{ name: "Verify", tasks: [{ content: "Run tests", status: "pending" }] },
		]);
		expect(getMessageText(result)).toContain('[auto-corrected] "list" entry "Plan"');
		expect((result.details as TodoToolDetails).corrections?.length).toBeGreaterThan(0);
	});

	it.each([
		[
			"nested phases inside a phase's items",
			{
				op: "init",
				list: [
					{
						phase: "Work",
						items: [
							{ phase: "Foundation", items: ["Survey code"] },
							{ phase: "Verification", items: ["Run checks"] },
							{ phase: "Report", items: ["Write report"] },
						],
					},
				],
			},
			["Foundation", "Verification", "Report"],
		],
		[
			"content records inside a phase's items",
			{
				op: "init",
				list: [{ phase: "Setup", items: [{ taskId: "x", content: "Read the brief" }, "Write tests"] }],
			},
			["Setup"],
		],
		[
			"top-level items holding phase records",
			{
				op: "init",
				items: [
					{ phase: "Setup", items: ["Survey code"] },
					{ phase: "Verify", items: ["Run checks"] },
				],
			},
			["Setup", "Verify"],
		],
		[
			"top-level items holding content records",
			{ op: "init", items: [{ content: "Read the brief" }, { content: "Write tests" }] },
			[DEFAULT_INIT_PHASE],
		],
		[
			"nameless phases get default names",
			{ op: "init", list: [{ items: ["Survey code"] }, { items: ["Run checks"] }] },
			[DEFAULT_INIT_PHASE, `${DEFAULT_INIT_PHASE} 2`],
		],
		[
			"a nameless phase skips an already-used default name",
			{
				op: "init",
				list: [{ phase: DEFAULT_INIT_PHASE, items: ["Survey code"] }, { items: ["Run checks"] }],
			},
			[DEFAULT_INIT_PHASE, `${DEFAULT_INIT_PHASE} 2`],
		],
		[
			"a phase with no tasks is dropped",
			{ op: "init", list: [{ phase: "Empty" }, { phase: "Setup", items: ["Survey code"] }] },
			["Setup"],
		],
		[
			"a JSON-string list is parsed",
			{ op: "init", list: JSON.stringify([{ phase: "Setup", items: ["Survey code"] }]) },
			["Setup"],
		],
		[
			"stray strings mixed with phases are dropped",
			{ op: "init", list: ["items", { phase: "Setup", items: ["Survey code"] }] },
			["Setup"],
		],
		["an op with stray punctuation is stripped", { op: "view}" }, []],
	])("normalizes %s", async (_shape, params, expectedPhases) => {
		const result = await runTodo(params);

		expect(result.isError).not.toBe(true);
		expect(getMessageText(result)).toContain("[auto-corrected]");
		expect(phaseNames(result)).toEqual(expectedPhases);
	});

	it.each([
		[
			"strings mixed with phase records in one items array",
			{
				op: "init",
				list: [{ phase: "Setup", items: ["Do thing", { phase: "Nested", items: ["Nested task"] }] }],
			},
		],
		["a list made only of strings", { op: "init", list: ["Survey code", "Write tests"] }],
		[
			"a list whose phases are all empty",
			{ op: "init", list: [{ phase: "Empty", items: [] }, { phase: "Also empty" }] },
		],
		["an unparseable JSON string", { op: "init", list: "not json {" }],
	])("still rejects %s", async (_shape, params) => {
		const result = await runTodo(params);

		expect(result.isError).toBe(true);
		expect(getMessageText(result)).not.toContain("[auto-corrected]");
	});

	it("ignores a caller-sent __todoPreparedCorrections key on a canonical init", async () => {
		const result = await runTodo({
			op: "init",
			list: [{ phase: "Setup", items: ["Survey code"] }],
			__todoPreparedCorrections: ["[auto-corrected] injected"],
		});

		expect(result.isError).not.toBe(true);
		expect(getMessageText(result)).not.toContain("injected");
		const details = result.details as TodoToolDetails;
		expect(details.corrections ?? []).toEqual([]);
	});

	// senpi#5336 review: a prepare-time correction must never widen a malformed or op-less
	// call into a bulk change. Every row runs through the agent loop's prepare -> validate
	// -> execute path against the same seeded list, so a widened correction shows up as a
	// silent success where an error is expected, or as a changed list where none is allowed.
	const seededPhases: TodoPhase[] = [
		{
			name: "Setup",
			tasks: [
				{ content: "A", status: "in_progress" },
				{ content: "B", status: "pending" },
			],
		},
		{ name: "Work", tasks: [{ content: "C", status: "pending" }] },
	];

	async function runTodoOnSeededList(params: Record<string, unknown>) {
		const harness = await createHarnessWithTodoExtension();
		harnesses.push(harness);
		harness.setResponses([
			...responsesForTodo({
				op: "init",
				list: [
					{ phase: "Setup", items: ["A", "B"] },
					{ phase: "Work", items: ["C"] },
				],
			}),
			...responsesForTodo(params),
		]);

		await harness.session.prompt("seed the list");
		const seeded = getLatestPhasesFromBranchEntries(await harness.sessionManager.getBranch());
		expect(seeded).toEqual(seededPhases);
		await harness.session.prompt("run the case");
		return {
			result: getLatestTodoResult(harness),
			phases: getLatestPhasesFromBranchEntries(await harness.sessionManager.getBranch()),
			seeded,
		};
	}

	type SeededOutcome = { error: true } | { error: false; expectedPhases: TodoPhase[]; notice: string };

	it.each([
		["an op with a task number inside it", { op: "rm 2" }, { error: true }],
		["an op with a task number after it naming a phase", { op: "rm 2", phase: "Setup" }, { error: true }],
		["an op with a task number before it naming a task", { op: " 2rm", task: "A" }, { error: true }],
		["an op with a task selector inside it", { op: "done #1" }, { error: true }],
		["a punctuated destructive op with no target", { op: "drop!" }, { error: true }],
		["a punctuated targeting op with no target", { op: "start?" }, { error: true }],
		["an op with an interior hyphen", { op: "re-move" }, { error: true }],
		[
			"op-less phase records in items against a seeded list",
			{ items: [{ phase: "New", items: ["X"] }] },
			{ error: true },
		],
		["op-less content records in items with a phase", { phase: "Setup", items: [{ content: "x" }] }, { error: true }],
		[
			"a punctuated done that carries its target",
			{ op: "done.", task: "A" },
			{
				error: false,
				expectedPhases: [
					{
						name: "Setup",
						tasks: [
							{ content: "A", status: "completed" },
							{ content: "B", status: "in_progress" },
						],
					},
					{ name: "Work", tasks: [{ content: "C", status: "pending" }] },
				],
				notice: '[auto-corrected] "op" "done." is not a known operation',
			},
		],
		[
			"an explicit init with phase records in items",
			{ op: "init", items: [{ phase: "New", items: ["X"] }] },
			{
				error: false,
				expectedPhases: [{ name: "New", tasks: [{ content: "X", status: "in_progress" }] }],
				notice: '[auto-corrected] "items" held phase records',
			},
		],
	] as Array<[string, Record<string, unknown>, SeededOutcome]>)(
		"never widens %s into a bulk change or a list replacement",
		async (_shape, params, expected) => {
			const { result, seeded, phases } = await runTodoOnSeededList(params);

			if (expected.error) {
				expect(result.isError).toBe(true);
				expect(getMessageText(result)).not.toContain("[auto-corrected]");
				expect(phases).toEqual(seeded);
				return;
			}

			expect(result.isError).not.toBe(true);
			expect(getMessageText(result)).toContain(expected.notice);
			expect((result.details as TodoToolDetails).corrections?.length).toBeGreaterThan(0);
			expect(phases).toEqual(expected.expectedPhases);
		},
	);
});
