import { createSessionLogger, type SessionLogger } from "../../../session-log.ts";
import { SettingsManager } from "../../../settings-manager.ts";
import type { TodoFirstTurnPlan } from "../../../settings-shapes.ts";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import { registerTodoCommand } from "./commands.ts";
import { FIRST_TURN_CUSTOM_TYPE, FIRST_TURN_REMINDER, shouldArmFirstTurn, withForcedTodoChoice } from "./first-turn.ts";
import { phasesFromCursorTodos } from "./native-todo-mirror.ts";
import { watchSessionWorking } from "./session-working.ts";
import { resolveActivePresetName } from "../prompt-preset/active-preset.ts";
import { presetFirstTurnPlanDefault, presetOwnsTodoRules, presetSharedSections } from "../prompt-preset/contract.ts";
import { FULL_TASK_MANAGEMENT_SECTION, TASK_MANAGEMENT_SECTION } from "./prompt.ts";
import {
	clonePhases,
	getLatestTodoStateFromBranchEntries,
	getTodoStateFromToolResult,
	nextActionableTask,
	type TodoAsk,
	type TodoCompletionTransition,
	type TodoPhase,
	type TodoState,
} from "./state.ts";
import { TODO_STATE_ENTRY_TYPE } from "./todo-types.ts";
import { getTodoWidgetModel } from "./todo-widget.ts";
import { TodoWidgetComponent } from "./todo-widget-component.ts";
import { registerTodoTool } from "./tools/todo.ts";

/** The user's `todo.firstTurnPlan`, else the default the active prompt preset declares. */
function readFirstTurnPlan(ctx: ExtensionContext, presetDefault: TodoFirstTurnPlan): TodoFirstTurnPlan {
	return SettingsManager.create(ctx.cwd, ctx.agentDir, {
		projectTrusted: ctx.isProjectTrusted(),
	}).getTodoFirstTurnPlan(presetDefault);
}

/** Every handler here reads or drives the session, so it belongs to the loop's side of a split session (S39). */
const LOOP = { runs: "brain" } as const;

const sameState = (a: TodoState, b: TodoState): boolean => JSON.stringify(a) === JSON.stringify(b);

export default function todotoolsExtension(pi: ExtensionAPI): void {
	let currentState: TodoState = { phases: [], ask: undefined };
	const executedHere = new Set<string>();
	// Armed by the first-turn opener; cleared once that run's first assistant message lands.
	let pendingForce: { forceNamed: boolean; logged: boolean } | undefined;
	let logger: SessionLogger | undefined;
	const clearPendingForce = (): void => {
		pendingForce = undefined;
	};

	const getCurrentPhases = (): TodoPhase[] => clonePhases(currentState.phases);

	const setCurrentPhases = (phases: TodoPhase[]): void => {
		currentState = { ...currentState, phases: clonePhases(phases) };
	};

	const getCurrentAsk = (): TodoAsk | undefined => currentState.ask;

	const setCurrentAsk = (ask: TodoAsk | undefined): void => {
		currentState = { ...currentState, ask };
	};

	const syncWidget = (ctx: ExtensionContext, completedTasks: readonly TodoCompletionTransition[] = []): void => {
		const model = getTodoWidgetModel(currentState.phases, { working: isSessionWorking() });
		ctx.ui.setWidget(
			"todo-sidebar",
			model ? (tui, theme) => new TodoWidgetComponent(tui, theme, model, completedTasks) : undefined,
		);
	};

	// Registered before the session_start resync below, so that resync already reads the new session's liveness.
	const isSessionWorking = watchSessionWorking(pi, (ctx) => {
		if (nextActionableTask(currentState.phases)) syncWidget(ctx);
	});

	const syncFromSession = async (ctx: ExtensionContext): Promise<void> => {
		currentState = getLatestTodoStateFromBranchEntries(await ctx.sessionManager.getBranch());
		syncWidget(ctx);
	};

	pi.on(
		"session_start",
		async (_event, ctx) => {
			clearPendingForce();
			await syncFromSession(ctx);
		},
		LOOP,
	);

	pi.on(
		"session_tree",
		async (_event, ctx) => {
			clearPendingForce();
			await syncFromSession(ctx);
		},
		LOOP,
	);

	pi.on("agent_end", clearPendingForce, LOOP);
	pi.on("session_abort", clearPendingForce, LOOP);
	pi.on("session_shutdown", clearPendingForce, LOOP);

	pi.on(
		"message_end",
		async (event, ctx) => {
			const message = event.message;
			if (message?.role === "assistant") clearPendingForce();
			// A todo call that ran outside this process (on a hand) returns its list in the result's details: adopt it so
			// the widget, /todo and the next call see it. A call this instance ran already set its list, and its result
			// arrives only after the whole batch, so adopting it would bring back an older list.
			if (message?.role === "toolResult" && message.toolName === "todo") {
				if (executedHere.delete(message.toolCallId)) return;
				const ranElsewhere = getTodoStateFromToolResult(message);
				if (ranElsewhere !== undefined && !sameState(ranElsewhere, currentState)) {
					currentState = ranElsewhere;
					syncWidget(ctx);
				}
				return;
			}
			if (message?.role !== "assistant" || !Array.isArray(message.content)) {
				return;
			}
			for (const block of message.content) {
				if (block.type !== "toolCall" || block.name !== "todo" || block.arguments?.op) {
					continue;
				}
				const phases = phasesFromCursorTodos(block.arguments?.todos);
				if (phases === undefined) {
					continue;
				}
				setCurrentPhases(phases);
				const ask = getCurrentAsk();
				pi.appendEntry(TODO_STATE_ENTRY_TYPE, { schema: "v2", phases, ...(ask ? { ask } : {}) });
				syncWidget(ctx);
			}
		},
		LOOP,
	);

	pi.on(
		"before_agent_start",
		async (event, ctx) => {
			const preset = resolveActivePresetName(ctx);
			const section =
				presetSharedSections(preset) === "full" ? FULL_TASK_MANAGEMENT_SECTION : TASK_MANAGEMENT_SECTION;
			// A preset whose core states the todo rules gets no second copy of them (senpi#7101).
			const systemPrompt = presetOwnsTodoRules(preset) ? event.systemPrompt : `${event.systemPrompt}\n${section}`;
			if (event.preview) return { systemPrompt };
			const branchEntries = await ctx.sessionManager.getBranch();
			const setting = readFirstTurnPlan(ctx, presetFirstTurnPlanDefault(preset));
			const armed = shouldArmFirstTurn({
				preview: event.preview,
				trigger: event.trigger,
				prompt: event.prompt,
				branchEntries,
				todoActive: pi.getActiveTools().includes("todo"),
				setting,
				mode: ctx.mode,
			});
			if (!armed) return { systemPrompt };
			pendingForce = { forceNamed: setting === "force", logged: false };
			return {
				systemPrompt,
				message: { customType: FIRST_TURN_CUSTOM_TYPE, content: FIRST_TURN_REMINDER, display: false },
			};
		},
		{ previewSafe: true, policySafe: true, ...LOOP },
	);

	pi.on(
		"before_provider_request",
		async (event, ctx) => {
			if (!pendingForce) return undefined;
			const forced = pendingForce.forceNamed
				? withForcedTodoChoice(event.payload, event.model ?? ctx.model)
				: undefined;
			if (!pendingForce.logged) {
				pendingForce.logged = true;
				logger ??= createSessionLogger(ctx.agentDir);
				logger.info("todo_first_turn", { mode: forced === undefined ? "reminder-only" : "forced" });
			}
			return forced;
		},
		LOOP,
	);

	const noteExecuted = (toolCallId: string): void => {
		executedHere.add(toolCallId);
	};
	const accessors = { getCurrentPhases, setCurrentPhases, getCurrentAsk, setCurrentAsk, syncWidget, noteExecuted };
	registerTodoTool(pi, accessors);
	registerTodoCommand(pi, accessors);
}

export { findPhaseFuzzy, findTaskFuzzy, registerTodoCommand, tokenizeTodoArgs } from "./commands.ts";
export { markdownToPhases, phasesToMarkdown, resolveTodoMarkdownPath } from "./markdown.ts";
export { TASK_MANAGEMENT_SECTION } from "./prompt.ts";
export {
	appendItems,
	applyEntry,
	applyOpsToPhases,
	applyParams,
	clonePhases,
	cloneTask,
	DEFAULT_INIT_PHASE,
	describeAskNowNext,
	findPhaseByName,
	findTaskByContent,
	formatSummary,
	getCompletionTransitions,
	getLatestPhasesFromBranchEntries,
	getLatestTodoStateFromBranchEntries,
	getLatestTodosFromBranchEntries,
	getTaskTargets,
	getTodoMarker,
	getTodoResultLines,
	getTodoWidgetLines,
	initPhases,
	isIncompleteTodo,
	isTerminalTodoStatus,
	isTodoItem,
	isTodoItemArray,
	isTodoPhase,
	isTodoPhaseArray,
	nextActionableTask,
	normalizeInProgressTask,
	removeTasks,
	resolvePhaseOrError,
	resolveTaskOrError,
	sanitizeTodoText,
	TODO_STATE_ENTRY_TYPE,
	type TodoAsk,
	type TodoCompletionTransition,
	type TodoItem,
	type TodoOpEntry,
	type TodoOperation,
	type TodoPhase,
	type TodoState,
	type TodoStateEntry,
	type TodoStatus,
	type TodoToolDetails,
} from "./state.ts";
export { phaseRomanNumeral } from "./tools/todo.ts";
