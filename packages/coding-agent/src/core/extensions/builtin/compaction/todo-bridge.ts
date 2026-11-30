import type { CustomEntry, SessionEntry } from "../../../session-manager.ts";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import {
	getLatestPhasesFromBranchEntries,
	getLatestTodoStateFromBranchEntries,
	isTodoAsk,
	TODO_RESTORE_REQUEST_TYPE,
	type TodoAsk,
	type TodoPhase,
} from "../todotools/state.ts";

const TODO_SNAPSHOT_CUSTOM_TYPE = "compaction.todo-snapshot";
const TODO_SNAPSHOT_SCHEMA = "senpi.compaction.todo-snapshot.v1";
const TODO_STATE_ENTRY_TYPE = "senpi.todo-state";

export interface TodoEntry {
	id?: string;
	content?: string;
	text?: string;
	status?: string;
}

export type TodoSnapshotItems = TodoEntry[] | TodoPhase[];

export interface TodoSnapshotPayload {
	schema: typeof TODO_SNAPSHOT_SCHEMA;
	todos: TodoSnapshotItems;
	capturedAt: number;
	/** The user request the list served; the todo tool re-anchors to it when it rebuilds the list. */
	ask?: TodoAsk;
}

interface AppendEntryTarget {
	appendEntry<T = unknown>(customType: string, data?: T): void;
}

interface SendMessageTarget extends AppendEntryTarget {
	sendMessage<T = unknown>(
		message: { customType: string; content: string; display: boolean; details?: T },
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;
}

export interface RestoreResult<T extends TodoSnapshotItems = TodoSnapshotItems> {
	applied: boolean;
	restoredTodos: T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isTodoStatus(value: unknown): value is TodoEntry["status"] {
	// Legacy todowrite entries carried arbitrary status strings (e.g. "blocked").
	// The bridge is a pass-through snapshot carrier, not a validator: preserve
	// every string-status entry so restore never silently drops legacy todos.
	return value === undefined || typeof value === "string";
}

function isTodoEntry(value: unknown): value is TodoEntry {
	if (!isRecord(value)) return false;
	const hasId = typeof value.id === "string";
	const hasContent = typeof value.content === "string" || typeof value.text === "string";
	return (hasId || hasContent) && isTodoStatus(value.status);
}

function isTodoPhase(value: unknown): value is TodoPhase {
	if (!isRecord(value) || typeof value.name !== "string" || !Array.isArray(value.tasks)) return false;
	return value.tasks.every(isTodoEntry);
}

function isCustomTodoEntry(entry: SessionEntry): entry is CustomEntry {
	return (
		entry.type === "custom" &&
		(entry.customType.startsWith("todowrite") || entry.customType === TODO_STATE_ENTRY_TYPE)
	);
}

function isLegacyTodoListEntry(entry: SessionEntry): entry is CustomEntry {
	return entry.type === "custom" && entry.customType === "todo-list";
}

function readTodosFromEntry(entry: CustomEntry): TodoEntry[] {
	const data = entry.data;
	if (!isRecord(data)) return [];
	if (Array.isArray(data.todos)) return data.todos.filter(isTodoEntry);
	if (Array.isArray(data.phases)) {
		return data.phases.filter(isTodoPhase).flatMap((phase) => phase.tasks);
	}
	return [];
}

function isCustomEntryEnvelope(value: unknown): value is CustomEntry {
	return (
		isRecord(value) &&
		value.type === "custom" &&
		typeof value.id === "string" &&
		(value.parentId === null || typeof value.parentId === "string") &&
		typeof value.timestamp === "string" &&
		typeof value.customType === "string"
	);
}

function normalizeLegacySnapshotEntries(entries: CustomEntry[]): TodoSnapshotItems {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (!isLegacyTodoListEntry(entry) && !isCustomTodoEntry(entry)) continue;
		if (entry.customType === TODO_STATE_ENTRY_TYPE) {
			return getLatestPhasesFromBranchEntries(entries.slice(0, index + 1));
		}
		return readTodosFromEntry(entry);
	}
	return [];
}

function normalizeSnapshotItems(value: unknown): TodoSnapshotItems | null {
	if (!Array.isArray(value)) return null;
	if (value.every(isTodoPhase)) return value;
	if (value.every(isCustomEntryEnvelope)) return normalizeLegacySnapshotEntries(value);
	if (value.every(isTodoEntry)) return value;
	return null;
}

function findLatestTodoSnapshot(entries: readonly SessionEntry[]): TodoSnapshotPayload | null {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry.type !== "custom" || entry.customType !== TODO_SNAPSHOT_CUSTOM_TYPE) continue;
		const data = entry.data;
		if (!isRecord(data) || data.schema !== TODO_SNAPSHOT_SCHEMA) continue;
		const todos = normalizeSnapshotItems(data.todos);
		if (!todos) continue;
		return {
			schema: TODO_SNAPSHOT_SCHEMA,
			todos,
			capturedAt: typeof data.capturedAt === "number" ? data.capturedAt : 0,
			...(isTodoAsk(data.ask) ? { ask: data.ask } : {}),
		};
	}
	return null;
}

export function findTodoEntries(entries: SessionEntry[], options?: { branchId?: string }): TodoEntry[] {
	return entries
		.filter((entry) => isLegacyTodoListEntry(entry) || isCustomTodoEntry(entry))
		.filter((entry) => options?.branchId === undefined || entry.parentId === options.branchId)
		.flatMap(readTodosFromEntry);
}

export async function createTodoSnapshot(ctx: ExtensionContext): Promise<TodoSnapshotPayload> {
	const { phases, ask } = getLatestTodoStateFromBranchEntries(await ctx.sessionManager.getBranch());
	return {
		schema: TODO_SNAPSHOT_SCHEMA,
		todos: phases,
		capturedAt: Date.now(),
		...(ask ? { ask } : {}),
	};
}

export function persistTodoSnapshot(pi: AppendEntryTarget, snapshot: TodoSnapshotPayload): void {
	pi.appendEntry(TODO_SNAPSHOT_CUSTOM_TYPE, snapshot);
}

export function captureTodoSnapshot(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void>;
export function captureTodoSnapshot(currentTodos: TodoSnapshotItems, pi: AppendEntryTarget, branchId?: string): void;
export function captureTodoSnapshot(
	piOrTodos: ExtensionAPI | TodoSnapshotItems,
	ctxOrPi: ExtensionContext | AppendEntryTarget,
	_branchId?: string,
): void | Promise<void> {
	if (Array.isArray(piOrTodos)) {
		const pi = ctxOrPi as AppendEntryTarget;
		persistTodoSnapshot(pi, {
			schema: TODO_SNAPSHOT_SCHEMA,
			todos: piOrTodos,
			capturedAt: Date.now(),
		});
		return;
	}

	return createTodoSnapshot(ctxOrPi as ExtensionContext).then((snapshot) => persistTodoSnapshot(piOrTodos, snapshot));
}

export function restoreTodosIfMissing(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void>;
export function restoreTodosIfMissing<T extends TodoSnapshotItems>(
	snapshot: T,
	currentTodos: T,
	pi: AppendEntryTarget,
): RestoreResult<T>;
export function restoreTodosIfMissing(
	piOrSnapshot: ExtensionAPI | TodoSnapshotItems,
	ctxOrCurrentTodos: ExtensionContext | TodoSnapshotItems,
	_pi?: AppendEntryTarget,
): undefined | RestoreResult | Promise<void> {
	if (Array.isArray(piOrSnapshot) && Array.isArray(ctxOrCurrentTodos)) {
		if (ctxOrCurrentTodos.length > 0) {
			return { applied: false, restoredTodos: ctxOrCurrentTodos };
		}
		return { applied: piOrSnapshot.length > 0, restoredTodos: piOrSnapshot };
	}

	return restoreSessionTodosIfMissing(piOrSnapshot as SendMessageTarget, ctxOrCurrentTodos as ExtensionContext);
}

async function restoreSessionTodosIfMissing(pi: SendMessageTarget, ctx: ExtensionContext): Promise<void> {
	const branch = await ctx.sessionManager.getBranch();
	if (getLatestPhasesFromBranchEntries(branch).length > 0) return;

	const snapshot = findLatestTodoSnapshot(branch);
	if (!snapshot || snapshot.todos.length === 0) return;

	pi.sendMessage(
		{
			customType: TODO_RESTORE_REQUEST_TYPE,
			content: `Restore missing todo tasks from snapshot: ${JSON.stringify(snapshot.todos)}`,
			display: false,
			details: snapshot,
		},
		{ triggerTurn: true, deliverAs: "nextTurn" },
	);
}
