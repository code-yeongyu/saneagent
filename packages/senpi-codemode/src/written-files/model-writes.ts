import type { ToolCallHold } from "./window.ts";
import { isHookedWriteTool, type WrittenFiles } from "./written-files.ts";

type SessionEvent = "tool_call_ready" | "tool_execution_end" | "turn_start";
type OnSessionEvent = (event: SessionEvent, handler: (event: unknown) => unknown) => void;

const MAX_STARTED_CALLS = 256;

interface TrackedHold {
	readonly ready: Promise<ToolCallHold | undefined>;
}

export function observeModelWrites(on: OnSessionEvent, current: () => WrittenFiles | undefined): void {
	const started = new Map<string, TrackedHold>();
	const releaseTracked = async (tracked: TrackedHold, hooked: boolean) => {
		const hold = await tracked.ready;
		await hold?.end(hooked);
	};
	const releaseAll = async () => {
		const entries = [...started.values()];
		started.clear();
		await Promise.all(entries.map((entry) => releaseTracked(entry, false)));
	};
	on("tool_call_ready", async (event) => {
		const toolCallId = stringField(event, "toolCallId");
		const toolName = stringField(event, "toolName");
		if (toolCallId === undefined || toolName === undefined || !isHookedWriteTool(toolName)) return;
		const previous = started.get(toolCallId);
		started.delete(toolCallId);
		if (previous !== undefined) await releaseTracked(previous, false);
		if (started.size >= MAX_STARTED_CALLS) await releaseAll();
		const writer = current();
		if (writer === undefined) return;
		const tracked: TrackedHold = { ready: writer.startToolCall(toolName, field(event, "input")) };
		started.set(toolCallId, tracked);
		const hold = await tracked.ready;
		if (hold === undefined && started.get(toolCallId) === tracked) started.delete(toolCallId);
	});
	on("tool_execution_end", async (event) => {
		const toolCallId = stringField(event, "toolCallId");
		const tracked = toolCallId === undefined ? undefined : started.get(toolCallId);
		if (toolCallId === undefined || tracked === undefined) return;
		started.delete(toolCallId);
		await releaseTracked(tracked, field(event, "isError") !== true);
	});
	on("turn_start", releaseAll);
}

function field(event: unknown, name: string): unknown {
	return typeof event === "object" && event !== null ? Reflect.get(event, name) : undefined;
}

function stringField(event: unknown, name: string): string | undefined {
	const value = field(event, name);
	return typeof value === "string" ? value : undefined;
}
